import assert from 'node:assert/strict';
import test from 'node:test';

import { SERVICE_HEALTH_MESSAGE, type HealthSnapshot, serviceHealthFindings } from './service-health.ts';

const NOW = '2026-12-06T01:00:00Z';

function snapshot(overrides: Partial<HealthSnapshot> = {}): HealthSnapshot {
  return {
    units: [
      {
        name: 'card-machine-mastra.service',
        activeState: 'active',
        subState: 'running',
        nRestarts: 6,
        result: 'success',
        startLimitInterval: '1min',
      },
      {
        name: 'card-machine-run-view.service',
        activeState: 'active',
        subState: 'running',
        nRestarts: 0,
        result: 'success',
        startLimitInterval: '1min',
      },
    ],
    now: NOW,
    ...overrides,
  };
}

test('a healthy box has nothing to report', () => {
  assert.deepEqual(serviceHealthFindings(snapshot()), []);
});

test('restarts from ordinary work are not a loop, because the counter is only context', () => {
  // The proxy restarted 6 times over a day of deploys. On its own that counter must not fail the box.
  assert.deepEqual(serviceHealthFindings(snapshot()), []);
});

test('a unit that is cycling is named while it is still between restarts', () => {
  const findings = serviceHealthFindings(
    snapshot({
      units: [
        {
          name: 'card-machine-mastra.service',
          activeState: 'activating',
          subState: 'auto-restart',
          nRestarts: 414,
          result: 'exit-code',
          startLimitInterval: '1min',
        },
      ],
    }),
  );
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes('activating/auto-restart'), findings[0]!.message);
  assert.ok(findings[0]!.message.includes('last result exit-code'), findings[0]!.message);
});

test('a unit that stopped on its own start limit is named, and says how to clear it', () => {
  const findings = serviceHealthFindings(
    snapshot({
      units: [
        {
          name: 'card-machine-mastra.service',
          activeState: 'failed',
          subState: 'failed',
          nRestarts: 5,
          result: 'exit-code',
          startLimitInterval: '1min',
        },
      ],
    }),
  );
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes('failed/failed'), findings[0]!.message);
  assert.ok(findings[0]!.message.includes('Start request repeated too quickly'), findings[0]!.message);
  assert.ok(findings[0]!.message.includes('systemctl reset-failed'), findings[0]!.message);
});

// The 5 Dec shape: the unit looks healthy and is restarted for ever, because its limit is off.
// Reading the limit the running unit carries is what catches a box that never got the fix.
test('a unit still carrying StartLimitIntervalSec=0 is named even while it is running', () => {
  const findings = serviceHealthFindings(
    snapshot({
      units: [
        {
          name: 'card-machine-mastra.service',
          activeState: 'active',
          subState: 'running',
          nRestarts: 0,
          result: 'success',
          startLimitInterval: '0',
        },
      ],
    }),
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, 'card-machine-mastra.service');
  assert.ok(findings[0]!.message.includes('StartLimitIntervalSec=0'), findings[0]!.message);
});

test('reading no unit at all is a finding, never a silent pass', () => {
  const findings = serviceHealthFindings(snapshot({ units: [] }));
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes('no unit was read at all'), findings[0]!.message);
});

test('the message says what a restart loop is, so an operator knows why it failed', () => {
  const findings = serviceHealthFindings(
    snapshot({
      units: [
        {
          name: 'card-machine-run-view.service',
          activeState: 'inactive',
          subState: 'dead',
          nRestarts: 0,
          result: 'success',
          startLimitInterval: '1min',
        },
      ],
    }),
  );
  assert.ok(findings[0]!.message.startsWith(SERVICE_HEALTH_MESSAGE));
});
