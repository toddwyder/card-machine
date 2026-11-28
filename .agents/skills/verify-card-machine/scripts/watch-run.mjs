#!/usr/bin/env node
// Watches a Run view while a card runs: prints the stage, the step and the spend
// every time they change, and takes a screenshot on each change. Keeps watching
// through a mission control restart, so the log shows whether the run survived.
//
// Usage: node .agents/skills/verify-card-machine/scripts/watch-run.mjs [--base http://127.0.0.1:4314] [--out .e2e/live] [--every 3000] [--for 15] [--no-shots]

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
};

const base = option('base', 'http://127.0.0.1:4314').replace(/\/$/, '');
const out = option('out', '.e2e/live');
const every = Number(option('every', 3000));
const minutes = Number(option('for', 15));
const shots = !args.includes('--no-shots');
const deadline = Date.now() + minutes * 60_000;

mkdirSync(out, { recursive: true });

const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = shots
  ? await import(join(here, '..', '..', '..', '..', 'dashboard', 'node_modules', 'playwright-core', 'index.mjs'))
  : { chromium: null };

const browser = chromium ? await chromium.launch() : null;
const page = browser ? await browser.newPage({ viewport: { width: 1280, height: 900 } }) : null;
if (page) await page.goto(`${base}/control/`, { waitUntil: 'domcontentloaded' }).catch(() => {});

const clock = () => new Date().toISOString().slice(11, 19);
const slug = text => String(text ?? 'none').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const runs = new Set();
const stages = new Set();
const warnings = new Set();
const shotsTaken = [];
let outages = 0;
let survived = null;
let last = '';
let lastRun = null;
let shot = 0;
let reads = 0;
let offline = false;

while (Date.now() < deadline) {
  let snapshot;
  try {
    const response = await fetch(`${base}/control/api/run-view`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    snapshot = await response.json();
  } catch (error) {
    // A mission control restart is expected here; what matters is what comes back.
    if (!offline) {
      outages += 1;
      console.log(clock(), 'UNREACHABLE', error.message);
    }
    offline = true;
    await new Promise(resolve => setTimeout(resolve, every));
    continue;
  }

  reads += 1;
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
      console.log(clock(), 'NOT RUNNING', snapshot.lastResult ? `last=${JSON.stringify(snapshot.lastResult)}` : '', kinds.length ? `warnings=${kinds.join(',')}` : '');
    }

    if (page) {
      shot += 1;
      const name = `${String(shot).padStart(3, '0')}-${slug(run ? `${run.stage || 'no-stage'}-${run.steps.index}` : 'idle')}.png`;
      const path = join(out, name);
      try {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(500);
        await page.screenshot({ path, fullPage: true });
        shotsTaken.push(name);
      } catch (error) {
        console.log(clock(), 'NO SHOT', error.message);
      }
    }
  }

  await new Promise(resolve => setTimeout(resolve, every));
}

if (page) await page.close();
if (browser) await browser.close();

console.log('---');
console.log(`reads: ${reads}`);
console.log(`outages: ${outages} (survived: ${survived === null ? 'not seen' : survived ? 'yes, same run' : 'no'})`);
console.log(`runs: ${runs.size ? [...runs].join(' | ') : 'none'}`);
console.log(`stages: ${stages.size ? [...stages].join(' -> ') : 'none'}`);
console.log(`warnings: ${warnings.size ? [...warnings].join(', ') : 'none'}`);
console.log(`shots: ${shotsTaken.length ? `${shotsTaken.length} in ${out}` : 'none'}`);
process.exit(runs.size ? 0 : 2);
