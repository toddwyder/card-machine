// The proof the card asks for: the two recorded runs of 29 Nov replayed through the Run view's own
// model, held against the pull requests GitHub says they opened. Nothing here reads a database, so
// the recording itself is the evidence and the run can be replayed again in CI.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changes, framesOf, readRecording, reportsFrom } from './replay-run.ts';
import type { PullRequest } from './replay-run.ts';
import { readRunViewSettings } from '../dashboard/lib/run-view-settings.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const kept = (name: string): string => join(here, 'fixtures', 'recorded-runs', name);
const settings = readRunViewSettings(join(here, '..', 'dashboard', 'settings', 'run-view.json'));
const prs = JSON.parse(readFileSync(kept('pull-requests-29-nov.json'), 'utf8')) as PullRequest[];

const at = (iso: string): number => Date.parse(iso);
const frameNear = (frames: ReturnType<typeof framesOf>, iso: string) =>
  frames.find((frame) => frame.at >= at(iso)) ?? frames.at(-1)!;

test('the pull requests are the ones GitHub records, at the times it records them', () => {
  // Every pull request opened on 29 November, as `gh pr list` reported it. A fixture that drifts is
  // a replay that proves nothing, so the whole day is checked rather than the one the card turns on.
  const recorded: [number, string][] = [
    [35, '2026-11-29T01:01:40Z'],
    [36, '2026-11-29T02:25:07Z'],
    [37, '2026-11-29T06:13:55Z'],
    [38, '2026-11-29T06:14:05Z'],
    [39, '2026-11-29T06:14:22Z'],
    [40, '2026-11-29T16:12:46Z'],
    [41, '2026-11-29T16:33:52Z'],
    [42, '2026-11-29T18:33:56Z'],
    [43, '2026-11-29T19:56:16Z'],
    [44, '2026-11-29T20:38:11Z'],
    [45, '2026-11-29T22:03:38Z'],
    [46, '2026-11-29T22:54:19Z'],
  ];
  assert.deepEqual(
    prs.map((pr) => [pr.number, pr.createdAt]),
    recorded.map(([number, iso]) => [number, at(iso)]),
  );
});

test('the 21:27 run reports Autopilot-full step 1 and stays on it', () => {
  const recording = readRecording(kept('a1653eb6.json'));
  const reports = reportsFrom(recording.calls);
  const first = reports[0];
  assert.equal(first.playbook, 'autopilot-full');
  assert.equal(first.step, 1);
  assert.equal(first.status, 'in_progress');

  const frames = framesOf(recording, prs, settings);
  const early = frameNear(frames, '2026-11-29T21:30:00Z');
  const late = frameNear(frames, '2026-11-29T22:02:00Z');
  assert.equal(early.stage, 'Autopilot-full');
  assert.equal(late.stage, 'Autopilot-full');
  assert.equal(late.index, 1);
  assert.equal(late.total, 7);
  // 21:28 to 22:02, on the same step the whole way, which is the 44 minutes the card cites.
  assert.ok((late.onStepMs ?? 0) >= 30 * 60_000, `on step ${late.onStepMs} ms`);
});

test('the silent stretch from 21:36 to 22:02 reads as possibly stuck at seven minutes', () => {
  const recording = readRecording(kept('a1653eb6.json'));
  const frames = framesOf(recording, prs, settings);
  assert.deepEqual(frameNear(frames, '2026-11-29T21:43:00Z').warnings, []);
  assert.ok(frameNear(frames, '2026-11-29T21:44:00Z').warnings.includes('stuck'));
  assert.ok(frameNear(frames, '2026-11-29T22:02:00Z').warnings.includes('stuck'));
  assert.ok(!frameNear(frames, '2026-11-29T22:03:38Z').warnings.includes('stuck'));
});

test('PR 45 opening while step 1 of 7 is reported shows a disagreement and the run carries on', () => {
  const recording = readRecording(kept('a1653eb6.json'));
  const frames = framesOf(recording, prs, settings);
  const opened = frameNear(frames, '2026-11-29T22:03:38Z');
  assert.equal(opened.state, 'running');
  assert.match(opened.disagreement ?? '', /opened a pull request at 22:03 UTC/);
  assert.match(opened.disagreement ?? '', /step 1 of 7/);
  assert.match(opened.disagreement ?? '', /not a report of opening one/);
  assert.ok(changes(frames).some((frame) => frame.disagreement !== null && frame.index === 1));
});

test('the 21:27 run ends on the step its last word left in hand', () => {
  const recording = readRecording(kept('a1653eb6.json'));
  const frames = framesOf(recording, prs, settings);
  const ended = frameNear(frames, '2026-11-29T22:54:33Z');
  // The last list reported steps 1 to 4 done and step 5 in hand. Step 5's wording that day no longer
  // names today's step 5, so the record credits the run with the last step it did name, not step 1.
  assert.equal(ended.index, 4);
  assert.equal(ended.total, 7);
});

test('the 15:15 run never named a playbook, so a pull request is work its steps cannot account for', () => {
  const recording = readRecording(kept('a3eed03a.json'));
  assert.deepEqual(reportsFrom(recording.calls), []);
  const frames = framesOf(recording, prs, settings);
  const opened = frameNear(frames, '2026-11-29T16:12:46Z');
  assert.equal(opened.stage, '');
  assert.match(opened.disagreement ?? '', /opened a pull request at 16:12 UTC before reporting a step/);
});
