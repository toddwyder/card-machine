import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  FAILURE_BURST,
  SERVICE_HEALTH_MESSAGE,
  type HealthSnapshot,
  parseFailureLines,
  readFailureLog,
  serviceHealthFindings,
} from './service-health.ts';

const NOW = '2026-12-06T01:00:00Z';
const DAY_AGO = '2026-12-05T01:00:00Z';

function snapshot(overrides: Partial<HealthSnapshot> = {}): HealthSnapshot {
  return {
    units: [
      { name: 'card-machine-mastra.service', activeState: 'active', subState: 'running', nRestarts: 6, result: 'success' },
      { name: 'card-machine-run-view.service', activeState: 'active', subState: 'running', nRestarts: 0, result: 'success' },
    ],
    failures: [],
    now: NOW,
    ...overrides,
  };
}

function failures(count: number, unit = 'card-machine-mastra.service', at = NOW) {
  return Array.from({ length: count }, () => ({ at, unit }));
}

test('a healthy box has nothing to report', () => {
  assert.deepEqual(serviceHealthFindings(snapshot()), []);
});

test('restarts from ordinary work are not a loop, because the record says when they happened', () => {
  // The proxy restarted 6 times over a day of deploys. On its own that counter must not fail the box.
  const findings = serviceHealthFindings(snapshot({ failures: failures(2) }));
  assert.deepEqual(findings, []);
});

test('a unit that is cycling is named by the record its OnFailure handler wrote', () => {
  const findings = serviceHealthFindings(snapshot({ failures: failures(FAILURE_BURST) }));
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, 'card-machine-mastra.service');
  assert.ok(findings[0]!.message.includes('wrote it down 3 times in the last 60 minutes'), findings[0]!.message);
});

test('failures older than the window are history, not a loop', () => {
  const findings = serviceHealthFindings(snapshot({ failures: failures(FAILURE_BURST, 'card-machine-mastra.service', DAY_AGO) }));
  assert.deepEqual(findings, []);
});

test('a unit that is not running is named even when nothing was recorded', () => {
  const findings = serviceHealthFindings(
    snapshot({
      units: [
        { name: 'card-machine-mastra.service', activeState: 'activating', subState: 'auto-restart', nRestarts: 414, result: 'exit-code' },
      ],
    }),
  );
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes('activating/auto-restart'), findings[0]!.message);
  assert.ok(findings[0]!.message.includes('last result exit-code'), findings[0]!.message);
});

test('a failure recorded for some other unit does not fail this one', () => {
  const findings = serviceHealthFindings(snapshot({ failures: failures(FAILURE_BURST, 'some-other.service') }));
  assert.deepEqual(findings, []);
});

test('reading no unit at all is a finding, never a silent pass', () => {
  const findings = serviceHealthFindings(snapshot({ units: [] }));
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes('no unit was read at all'), findings[0]!.message);
});

test('the recorder line is read by its shape, and a line that is not one is skipped', () => {
  const text = [
    '2026-12-06T00:57:07Z probe-crashloop.service failed: NRestarts=0 Result=exit-code MainPID=0 state=activating/auto-restart',
    '',
    'not a record at all',
    '2026-12-06T00:57:12Z card-machine-mastra.service failed: NRestarts=1 Result=exit-code',
    'yesterday something happened',
    '2026-13-99T00:00:00Z card-machine-mastra.service failed: NRestarts=2',
  ].join('\n');
  assert.deepEqual(parseFailureLines(text), [
    { at: '2026-12-06T00:57:07Z', unit: 'probe-crashloop.service' },
    { at: '2026-12-06T00:57:12Z', unit: 'card-machine-mastra.service' },
  ]);
});

test('the message says what a restart loop is, so an operator knows why it failed', () => {
  const findings = serviceHealthFindings(snapshot({ failures: failures(FAILURE_BURST) }));
  assert.ok(findings[0]!.message.startsWith(SERVICE_HEALTH_MESSAGE));
});

function scratchLog(name: string, text: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'service-health-'));
  const path = join(dir, name);
  if (text !== null) writeFileSync(path, text);
  return path;
}

test('a failure record that has never been written is empty, not unreadable', () => {
  // On a fresh box the recorder has never fired. Calling that "cannot be read" would fail a healthy
  // box forever, and hiding it would let a real unreadable record pass too.
  const log = readFailureLog(scratchLog('card-service-failures.log', null));
  assert.deepEqual(log.records, []);
  assert.equal(log.readable, true);
});

test('a failure record that exists but cannot be read is reported, not treated as empty', () => {
  const unreadable = mkdtempSync(join(tmpdir(), 'service-health-dir-'));
  const log = readFailureLog(unreadable);
  assert.deepEqual(log.records, []);
  assert.equal(log.readable, false);
});

test('the user manager records are read directly, because ubuntu owns them', () => {
  const path = scratchLog(
    'card-service-failures.log',
    '2026-12-06T01:20:39Z card-machine-run-view.service failed: NRestarts=2 Result=exit-code scope=user\n',
  );
  const log = readFailureLog(path);
  assert.equal(log.readable, true);
  assert.deepEqual(log.records, [{ at: '2026-12-06T01:20:39Z', unit: 'card-machine-run-view.service' }]);
});

test('a loop recorded by the user manager still names the user unit as cycling', () => {
  const at = NOW;
  const findings = serviceHealthFindings(
    snapshot({ failures: Array.from({ length: FAILURE_BURST }, () => ({ at, unit: 'card-machine-run-view.service' })) }),
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, 'card-machine-run-view.service');
});
