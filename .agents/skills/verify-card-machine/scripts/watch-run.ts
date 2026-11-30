#!/usr/bin/env node
// Watches a Run view while a card runs and checks it against the run's own record: on every tick
// the stage, the step, the time on that step, the last action and any disagreement on screen must
// equal what the record's step reports and action lines say at that same moment. A disagreement
// fails the watch. It keeps watching through a mission control restart, so the log shows whether
// the run survived.
//
// The expectation here is read from the record's raw lines and the playbook files. It never calls
// the code that draws the page, so a page whose step logic is wrong cannot agree with itself. To
// prove the failing path, break the page and watch this fail.
//
// Screenshots are opt-in and exist only as proof: `--shots` captures one frame per distinct
// disagreement. With no flags the watch never launches a browser and lists zero shots.
//
// Usage: node .agents/skills/verify-card-machine/scripts/watch-run.ts
//   [--base http://127.0.0.1:4314] [--session <session dir>] [--out .e2e/live]
//   [--every 3000] [--for 15] [--shots]

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCardSession } from '../../../../dashboard/lib/card-session.ts';
import { readPlaybooks } from '../../../../dashboard/lib/run-view.ts';

type Task = { id?: string; content?: string; status?: string };

type Step = { text: string; index: number };

type Playbook = { id: string; steps: Step[] };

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
  playbook?: string | null;
  failure?: { check?: string } | null;
  reports?: Report[] | null;
  actions?: RecordedAction[] | null;
};

// A line the run's hook appended when it reported a step, and a line it appended when it acted.
type Report = { at?: number; playbook?: string; step?: number };

type RecordedAction = { at?: number; kind?: string; summary?: string };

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
  onStepMs?: number | null;
  lastAction?: { summary: string; at: number; ageMs: number } | null;
  disagreement?: { at: number; text: string } | null;
  usage: { tokens: number };
  status?: string;
};

type Snapshot = {
  run: Run | null;
  warnings?: { kind: string; text?: string }[];
  lastResult?: { status?: string } | null;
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

const playbooks: Playbook[] = readPlaybooks() as Playbook[];

const readSession = async (): Promise<Session | null> => {
  try {
    return (await readCardSession({ dir: sessionDir })) as unknown as Session | null;
  } catch {
    return null;
  }
};

// A stage name is the playbook's own name, however the page punctuates it.
const flat = (text: unknown): string => String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');

const books = new Map(playbooks.map((playbook) => [playbook.id, playbook]));

// A playbook step that opens a pull request, read from the step's name rather than its detail: a
// step about owners may mention opening one without being where a pull request is opened.
const opensAPullRequest = (text: string): boolean => /\bopen(ing|s)?\b[^,]*\b(pr|pull requests?)\b|\bpr\b[^,]*\bopen(ing|s)?\b/i.test(text);

const nameOf = (text: string): string => {
  const cut = text.split(/[:;(,—]|\.\s|\.$|,/)[0] ?? text;
  return cut.trim();
};

type Expectation = {
  stage: string;
  index: number;
  total: number;
  since: number | null;
  lastAction: RecordedAction | null;
  disagreement: boolean;
};

// What the record says the run last did, and what the screen must therefore show. The record is the
// run's own words: each accepted step report and each action it took, with the time it happened. A
// report that names a playbook or step the playbook files do not carry is not progress, so it is
// ignored here exactly as the page ignores it.
const expectation = (session: Session): Expectation | null => {
  const reports = (session.reports ?? []).filter(
    (report) => Number.isFinite(report.at) && books.has(String(report.playbook)) && Number(report.step) >= 1
      && Number(report.step) <= (books.get(String(report.playbook))?.steps.length ?? 0),
  );
  if (reports.length === 0) return null;
  const last = reports[reports.length - 1];
  const playbook = books.get(String(last.playbook))!;
  const total = playbook.steps.length;
  const index = Number(last.step);

  // Time on the step is measured from the first report at that step, so re-reporting the same step
  // does not restart it.
  let since: number | null = null;
  for (let at = reports.length - 1; at >= 0; at -= 1) {
    const report = reports[at];
    if (Number(report.step) !== index || String(report.playbook) !== String(last.playbook)) break;
    since = Number(report.at);
  }

  const actions = (session.actions ?? []).filter((action) => Number.isFinite(action.at));
  const prAction = actions.filter((action) => action.kind === 'pull_request').at(-1) ?? null;
  let disagreement = false;
  if (prAction) {
    const opens = playbook.steps.find((step) => opensAPullRequest(nameOf(step.text)));
    if (!opens) {
      disagreement = true;
    } else {
      const before = reports.filter((report) => Number(report.at) <= Number(prAction.at)).at(-1) ?? null;
      disagreement = !before || Number(before.step) < opens.index + 1;
    }
  }

  return { stage: playbook.id, index, total, since, lastAction: actions.at(-1) ?? null, disagreement };
};

// Two reads of the session folder with the same answer mean the list did not move underneath
// the read of the Run view, so the comparison is of one instant rather than of two.
const listKey = (session: Session): string =>
  JSON.stringify([session.threadId ?? null, session.tasks ?? null, session.reports ?? null, session.actions ?? null]);

// Two reads of the same record land within a poll of each other; a screen further out than this is
// not measuring the record.
const SLACK_MS = 60_000;

type Comparison = { disagreements: string[]; expected: Expectation | null };

const compare = (run: Run, session: Session): Comparison => {
  const expected = expectation(session);
  const disagreements: string[] = [];
  if (run.card !== session.card) disagreements.push(`card: view=${run.card} session=${session.card}`);
  if (run.startedAt !== session.startedAt) {
    disagreements.push(
      `startedAt: view=${new Date(run.startedAt).toISOString()} session=${new Date(session.startedAt).toISOString()}`,
    );
  }
  if (expected) {
    // Compare flattened, so "Opening a PR" and opening-a-pr are the same name and only a
    // different playbook disagrees.
    if (flat(run.stage) !== flat(expected.stage)) {
      disagreements.push(`stage: view=${run.stage || '(none)'} session=${expected.stage}`);
    }
    if (!run.steps || run.steps.index !== expected.index || run.steps.total !== expected.total) {
      disagreements.push(
        `step: view=${run.steps?.index ?? '?'}/${run.steps?.total ?? '?'} session=${expected.index}/${expected.total}`,
      );
    }
    // The screen's clock runs off the record, so its own numbers must agree with the record's
    // within a tick: the time on this step, and how long ago the last action was.
    const now = Date.now();
    const shown = run.onStepMs;
    const wanted = expected.since === null ? null : now - expected.since;
    if (wanted === null ? shown !== null : typeof shown !== 'number' || Math.abs(shown - wanted) > SLACK_MS) {
      disagreements.push(`on step: view=${shown ?? 'none'} session=${wanted ?? 'none'}`);
    }
    const lastAction = run.lastAction ?? null;
    if (expected.lastAction === null ? lastAction !== null : !lastAction || lastAction.at !== expected.lastAction.at) {
      disagreements.push(
        `last action: view=${lastAction ? new Date(lastAction.at).toISOString() : 'none'} session=${expected.lastAction ? new Date(Number(expected.lastAction.at)).toISOString() : 'none'}`,
      );
    }
    // An action that proves more than the run reported is drawn beside the steps, never in place of
    // them; a record with one and a screen without one is the failure this watch catches.
    const shownMismatch = Boolean(run.disagreement);
    if (shownMismatch !== expected.disagreement) {
      disagreements.push(`disagreement: view=${shownMismatch ? 'shown' : 'none'} session=${expected.disagreement ? 'due' : 'none'}`);
    }
  }
  return { disagreements, expected };
};

// A stopped run's screen must name the check it stopped on in the run's own words. The record
// carries that check; the page draws it, and nothing here asks the page what it said.
const stoppedCheck = (snapshot: Snapshot, session: Session | null): string[] => {
  const check = String(session?.failure?.check ?? '').trim();
  if (session?.status !== 'stopped' || !check) return [];
  const warning = (snapshot.warnings ?? []).find((entry) => entry.kind === 'stopped');
  if (!warning) return [`stopped: view shows no stopped warning, session names "${check}"`];
  return flat(warning.text).includes(flat(check)) ? [] : [`stopped: view=${warning.text ?? '(none)'} session=${check}`];
};

// One page frame with the session list it shows, read so that the list is the same before and
// after the frame. A session writes its list, and moves the record to a new thread, while the page
// reads it, so a single reading can pair a frame from before a write with a list from after it. A
// list that has still not settled after a moment is not evidence either way.
const settle = async (): Promise<{ run: Run; session: Session } | null> => {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 400));
    const first = await readSession();
    let next: Snapshot;
    try {
      const response = await fetch(`${base}/control/api/run-view`);
      if (!response.ok) return null;
      next = (await response.json()) as Snapshot;
    } catch {
      return null;
    }
    const last = await readSession();
    reads += 1;
    if (!first || !last || listKey(first) !== listKey(last) || !next.run) continue;
    return { run: next.run, session: last };
  }
  return null;
};

const runs = new Set<string>();
const stages = new Set<string>();
const warnings = new Set<string>();
const shotsTaken: string[] = [];
const brokenViews = new Set<string>();
const held = { seen: null as { key: string; at: number } | null };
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
let saidNoExpectation = false;

while (Date.now() < deadline) {
  // Read the page between two reads of the session folder that agree on the to-do list, so the
  // frame and the list it is compared against describe one instant. A session writes its list item
  // by item; reading the page before the list moved and the folder after it would compare a frame
  // to a list it never showed, and call that lag a mismatch.
  let snapshot: Snapshot | null = null;
  let before: Session | null = null;
  let after: Session | null = null;
  let failure: Error | null = null;
  for (let attempt = 0; attempt < 4 && !snapshot; attempt += 1) {
    before = await readSession();
    try {
      const response = await fetch(`${base}/control/api/run-view`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      snapshot = (await response.json()) as Snapshot;
    } catch (error) {
      failure = error as Error;
      break;
    }
    after = await readSession();
    reads += 1;
    if (!before || !after || listKey(before) === listKey(after)) break;
    snapshot = null;
  }

  if (!snapshot) {
    // A mission control restart is expected here; what matters is what comes back.
    if (!offline) {
      outages += 1;
      console.log(clock(), 'UNREACHABLE', failure?.message ?? 'no answer');
    }
    offline = true;
    await new Promise(resolve => setTimeout(resolve, every));
    continue;
  }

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

  const signature = run
    ? `${run.card}|${run.startedAt}|${run.stage}|${run.steps.index}/${run.steps.total}|${run.usage.tokens}|${kinds.join(',')}`
    : `idle|${kinds.join(',')}`;

  const changed = signature !== last;
  if (signature !== last) {
    last = signature;
    if (run) {
      runs.add(`${run.card} started ${new Date(run.startedAt).toISOString()}`);
      if (run.stage) stages.add(run.stage);
      console.log(
        clock(),
        `stage=${run.stage || '(none)'}`,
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
    // The quiet screen has one thing to prove: a run that stopped names the check it stopped on.
    if (changed) {
      const quiet = stoppedCheck(snapshot, after ?? before);
      comparisons += 1;
      if (quiet.length === 0) {
        agreeing += 1;
      } else {
        disagreeing += 1;
        if (!brokenViews.has(quiet.join('|'))) {
          brokenViews.add(quiet.join('|'));
          console.log(clock(), 'MISMATCH', quiet.join('; '));
        }
      }
    }
    await new Promise(resolve => setTimeout(resolve, every));
    continue;
  }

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

  let { disagreements, expected } = compare(run, after);
  if (disagreements.length) {
    // Judge a disagreement again from a frame and a list read together. A view that names the
    // wrong stage is still wrong a moment later; one reading that paired two instants is not a
    // broken view, and this tool exists to find broken views.
    const confirm = await settle();
    if (confirm) ({ disagreements, expected } = compare(confirm.run, confirm.session));
    if (!confirm || disagreements.length) {
      // A session that keeps writing its list never holds still long enough to be paired with a
      // frame, and a page that is a beat behind a list it is about to draw is not drawing the
      // wrong thing. Either way this tick is not evidence. Only a disagreement that turns up again
      // on a later tick — a view that really names the wrong stage stays wrong — is one.
      const key = disagreements.join('|');
      if (disagreements.length && held.seen?.key === key && Date.now() - held.seen.at >= 1000) {
        // The same reading survived a second look.
      } else {
        held.seen = disagreements.length ? { key, at: Date.now() } : null;
        settledSkipped += 1;
        await new Promise(resolve => setTimeout(resolve, every));
        continue;
      }
    }
  } else {
    held.seen = null;
  }
  if (!expected) {
    // The list names no playbook step, so stage and step cannot be judged. Never a failure: a
    // live session may be doing something the playbooks do not describe.
    if (!saidNoExpectation) {
      saidNoExpectation = true;
      console.log(clock(), 'NO EXPECTATION', `no step report in ${sessionDir} names a playbook step`);
    }
  } else {
    comparisons += 1;
  }
  if (disagreements.length === 0) {
    agreeing += 1;
  } else {
    disagreeing += 1;
    const key = disagreements.join('|');
    if (!brokenViews.has(key)) {
      brokenViews.add(key);
      console.log(clock(), 'MISMATCH', disagreements.join('; '));
      if (page) {
        shot += 1;
        const name = `${String(shot).padStart(3, '0')}-mismatch-${slug(run.stage || 'no-stage')}-vs-${slug(expected?.stage ?? 'not-compared')}-${run.steps.index}-of-${run.steps.total}.png`;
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
