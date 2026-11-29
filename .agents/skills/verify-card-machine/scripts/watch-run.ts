#!/usr/bin/env node
// Watches a Run view while a card runs and checks it against the session the run reads:
// on every tick the stage, the step and the card on screen must equal the ones the
// session's own to-do list produces at that same moment. A disagreement fails the watch.
// It keeps watching through a mission control restart, so the log shows whether the run survived.
//
// Screenshots are opt-in and exist only as proof: `--shots` captures one frame per distinct
// disagreement. With no flags the watch never launches a browser and lists zero shots.
//
// Usage: node .agents/skills/verify-card-machine/scripts/watch-run.ts
//   [--base http://127.0.0.1:4314] [--session <session dir>] [--out .e2e/live]
//   [--every 3000] [--for 15] [--shots] [--break-stage <stage>]
//
// --break-stage is proof-only: it pretends the Run view reported that stage, so a watcher run
// can show it fails when the view is wrong without touching the app.

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCardSession } from '../../../../dashboard/lib/card-session.mjs';
import { readPlaybooks, runSteps } from '../../../../dashboard/lib/run-view.mjs';

type Task = { id?: string; content?: string; status?: string };

type Session = {
  card: string;
  title?: string;
  startedAt: number;
  endedAt: number | null;
  status: string;
  threadId: string;
  tasks: Task[] | null;
  tokens?: number;
  lastActivityAt?: number;
};

type Steps = {
  list: { short: string }[];
  index: number;
  total: number;
  stage: string;
  current?: { short: string };
};

type Run = {
  card: string;
  startedAt: number;
  stage: string;
  step?: string;
  steps: Steps;
  usage: { tokens: number };
  status?: string;
};

type Snapshot = {
  run: Run | null;
  warnings?: { kind: string }[];
  lastResult?: unknown;
};

const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : (args[index + 1] ?? fallback);
};

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..');
const base = option('base', 'http://127.0.0.1:4314').replace(/\/$/, '');
const sessionDir = option('session', join(root, '.artifacts', 'run-view'));
const out = option('out', '.e2e/live');
const every = Number(option('every', '3000'));
const minutes = Number(option('for', '15'));
const shots = args.includes('--shots');
const breakStage = option('break-stage', '');
const deadline = Date.now() + minutes * 60_000;

mkdirSync(out, { recursive: true });

const { chromium } = shots
  ? await import(join(root, 'dashboard', 'node_modules', 'playwright-core', 'index.mjs'))
  : { chromium: null };

const browser = chromium ? await chromium.launch() : null;
const page = browser ? await browser.newPage({ viewport: { width: 1280, height: 900 } }) : null;
if (page) await page.goto(`${base}/control/`, { waitUntil: 'domcontentloaded' }).catch(() => {});

const clock = (): string => new Date().toISOString().slice(11, 19);
const slug = (text: unknown): string =>
  String(text ?? 'none')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const playbooks = readPlaybooks();

const readSession = async (): Promise<Session | null> => {
  try {
    return (await readCardSession({ dir: sessionDir })) as unknown as Session | null;
  } catch {
    return null;
  }
};

// What the session's to-do list says the run should show at this moment.
const expectedSteps = (session: Session): Steps => runSteps(session.tasks ?? [], playbooks) as Steps;

// Two reads of the session folder with the same answer mean the list did not move underneath
// the read of the Run view, so the comparison is of one instant rather than of two.
const listKey = (session: Session): string => JSON.stringify(session.tasks ?? null);

type Comparison = { disagreements: string[]; expected: Steps };

const compare = (run: Run, session: Session): Comparison => {
  const expected = expectedSteps(session);
  const disagreements: string[] = [];
  if (run.card !== session.card) disagreements.push(`card: view=${run.card} session=${session.card}`);
  if (run.startedAt !== session.startedAt) {
    disagreements.push(
      `startedAt: view=${new Date(run.startedAt).toISOString()} session=${new Date(session.startedAt).toISOString()}`,
    );
  }
  if (run.stage !== expected.stage) disagreements.push(`stage: view=${run.stage || '(none)'} session=${expected.stage || '(none)'}`);
  if (run.steps.index !== expected.index) disagreements.push(`step index: view=${run.steps.index} session=${expected.index}`);
  if (run.steps.total !== expected.total) disagreements.push(`step total: view=${run.steps.total} session=${expected.total}`);
  return { disagreements, expected };
};

const runs = new Set<string>();
const stages = new Set<string>();
const warnings = new Set<string>();
const shotsTaken: string[] = [];
const brokenViews = new Set<string>();
let outages = 0;
let survived: boolean | null = null;
let last = '';
let lastRun: Run | null = null;
let shot = 0;
let reads = 0;
let comparisons = 0;
let settledSkipped = 0;
let agreeing = 0;
let disagreeing = 0;
let offline = false;
let saidNoSession = false;

while (Date.now() < deadline) {
  let snapshot: Snapshot;
  try {
    const response = await fetch(`${base}/control/api/run-view`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    snapshot = (await response.json()) as Snapshot;
  } catch (error) {
    // A mission control restart is expected here; what matters is what comes back.
    if (!offline) {
      outages += 1;
      console.log(clock(), 'UNREACHABLE', (error as Error).message);
    }
    offline = true;
    await new Promise(resolve => setTimeout(resolve, every));
    continue;
  }

  reads += 1;
  const before = await readSession();
  const after = await readSession();
  const run = snapshot.run;
  if (offline) {
    // Back after an outage: say whether it is the same run, not a run that replaced it.
    const same = run && lastRun && run.startedAt === lastRun.startedAt;
    if (same) survived = true;
    const which = !run ? 'no run' : !lastRun ? 'first run' : same ? 'same run' : 'different run';
    console.log(
      clock(),
      'REACHABLE AGAIN',
      run ? `${which}: ${run.card} started ${new Date(run.startedAt).toISOString()}` : which,
    );
    offline = false;
  }
  if (run) lastRun = run;
  const kinds = (snapshot.warnings ?? []).map(warning => warning.kind);
  for (const kind of kinds) warnings.add(kind);

  const shownStage = run && breakStage ? breakStage : run?.stage;
  const signature = run
    ? `${run.card}|${run.startedAt}|${shownStage}|${run.steps.index}/${run.steps.total}|${run.usage.tokens}|${kinds.join(',')}`
    : `idle|${kinds.join(',')}`;

  if (signature !== last) {
    last = signature;
    if (run) {
      runs.add(`${run.card} started ${new Date(run.startedAt).toISOString()}`);
      if (run.stage) stages.add(run.stage);
      console.log(
        clock(),
        `stage=${shownStage || '(none)'}`,
        `step=${run.steps.index}/${run.steps.total}`,
        `tokens=${run.usage.tokens}`,
        `state=${run.status ?? '?'}`,
        kinds.length ? `warnings=${kinds.join(',')}` : '',
      );
    } else {
      console.log(
        clock(),
        'NOT RUNNING',
        snapshot.lastResult ? `last=${JSON.stringify(snapshot.lastResult)}` : '',
        kinds.length ? `warnings=${kinds.join(',')}` : '',
      );
    }
  }

  // Compare only when a run is on screen and the session folder held still across the read.
  if (!run) {
    await new Promise(resolve => setTimeout(resolve, every));
    continue;
  }

  const view: Run = breakStage ? { ...run, stage: breakStage } : run;
  if (!before || !after || listKey(before) !== listKey(after) || after.endedAt !== null) {
    // A session that is not live, or that moved between the two reads, cannot be compared to
    // the frame that was already fetched; say so once rather than counting it as a mismatch.
    if (!saidNoSession && (!before || !after || after.endedAt !== null)) {
      saidNoSession = true;
      console.log(clock(), 'NO SESSION', `no live session in ${sessionDir}, waiting for one`);
    }
    settledSkipped += 1;
    await new Promise(resolve => setTimeout(resolve, every));
    continue;
  }

  comparisons += 1;
  const { disagreements, expected } = compare(view, after);
  if (disagreements.length === 0) {
    agreeing += 1;
  } else {
    disagreeing += 1;
    const key = disagreements.join('|');
    if (!brokenViews.has(key)) {
      brokenViews.add(key);
      console.log(clock(), 'MISMATCH', disagreements.join('; '), `(expected step ${expected.index}/${expected.total})`);
      if (page) {
        shot += 1;
        const name = `${String(shot).padStart(3, '0')}-mismatch-${slug(view.stage || 'no-stage')}-vs-${slug(expected.stage || 'no-stage')}-${view.steps.index}-of-${view.steps.total}.png`;
        const path = join(out, name);
        try {
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForTimeout(500);
          await page.screenshot({ path, fullPage: true });
          shotsTaken.push(name);
        } catch (error) {
          console.log(clock(), 'NO SHOT', (error as Error).message);
        }
      }
    }
  }

  await new Promise(resolve => setTimeout(resolve, every));
}

if (page) await page.close();
if (browser) await browser.close();

const verdict = disagreeing > 0 ? 'failed' : comparisons > 0 ? 'passed' : 'no comparison made';
console.log('---');
console.log(`session: ${sessionDir}`);
console.log(`reads: ${reads}`);
console.log(`outages: ${outages} (survived: ${survived === null ? 'not seen' : survived ? 'yes, same run' : 'no'})`);
console.log(`runs: ${runs.size ? [...runs].join(' | ') : 'none'}`);
console.log(`stages: ${stages.size ? [...stages].join(' -> ') : 'none'}`);
console.log(`warnings: ${warnings.size ? [...warnings].join(', ') : 'none'}`);
console.log(`comparisons: ${comparisons} (agree ${agreeing}, disagree ${disagreeing}, unsettled ${settledSkipped})`);
console.log(`verdict: ${verdict}`);
console.log(`shots: ${shotsTaken.length ? `${shotsTaken.length} in ${out}` : 'none'}`);
process.exit(disagreeing > 0 ? 1 : comparisons > 0 ? 0 : 2);
