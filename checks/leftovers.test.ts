import assert from 'node:assert/strict';
import test from 'node:test';

import { LEFTOVERS_MESSAGE, type LeftoverSnapshot, type UnitRecord, leftoverFindings } from './leftovers.ts';

const NOW = '2026-12-06T05:30:00Z';

function record(name: string, overrides: Partial<UnitRecord> = {}): UnitRecord {
  return {
    name,
    fragmentPath: `/etc/systemd/system/${name}`,
    user: '',
    activeState: 'active',
    subState: 'running',
    slice: 'system.slice',
    sliceOf: '',
    ...overrides,
  };
}

function snapshot(overrides: Partial<LeftoverSnapshot> = {}): LeftoverSnapshot {
  return {
    system: [
      record('card-machine-mastra.service', { user: 'card-machine', fragmentPath: '/etc/systemd/system/card-machine-mastra.service' }),
      record('card-machine-run-view.service', { user: '' }),
    ],
    user: [],
    now: NOW,
    ...overrides,
  };
}

test('a box that ships only its own units has nothing to report', () => {
  assert.deepEqual(leftoverFindings(snapshot()), []);
});

test('the transient probe that ran as root for two hours is named whatever it is called', () => {
  // The 6 Dec proof swept for `card-probe-*` and missed this one, which is named `card-lim-probe-b`
  // and was hand-started as root with `/usr/local/bin/node /tmp/card-limiter-healthy.cjs`.
  const findings = leftoverFindings(
    snapshot({
      system: [
        ...snapshot().system,
        record('card-lim-probe-b.service', {
          fragmentPath: '/run/systemd/transient/card-lim-probe-b.service',
          user: '',
          subState: 'running',
        }),
      ],
    }),
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, 'card-lim-probe-b.service');
  assert.ok(findings[0]!.message.startsWith(LEFTOVERS_MESSAGE), findings[0]!.message);
  assert.ok(findings[0]!.message.includes('running as root'), findings[0]!.message);
});

test('a run unit on the machine is transient too, and is not a leftover', () => {
  // Every card run unit is started by systemd-run, so being transient proves nothing on its own.
  const findings = leftoverFindings(
    snapshot({
      system: [
        ...snapshot().system,
        record('card-2f7c-run.service', {
          fragmentPath: '/run/systemd/transient/card-2f7c-run.service',
          user: 'card-janitor',
        }),
      ],
    }),
  );
  assert.deepEqual(findings, []);
});

test('a transient probe in the user manager is a leftover, because no user unit carries a User', () => {
  const findings = leftoverFindings(
    snapshot({
      user: [
        record('probe.service', { fragmentPath: '/run/user/1000/systemd/transient/probe.service', user: '', subState: 'running' }),
      ],
    }),
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, 'probe.service');
});

test('an empty slice nothing needs is named, and one holding a unit is not', () => {
  const findings = leftoverFindings(
    snapshot({
      system: [
        ...snapshot().system,
        record('system-probe\\x2dfailed.slice', { fragmentPath: '', activeState: 'active', subState: 'active', slice: 'system.slice' }),
        record('system-modprobe.slice', { fragmentPath: '', activeState: 'active', subState: 'active', slice: 'system.slice' }),
        record('modprobe@drm.service', { fragmentPath: '', slice: 'system-modprobe.slice' }),
      ],
    }),
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, 'system-probe\\x2dfailed.slice');
  assert.ok(findings[0]!.message.includes("'systemctl stop system-probe\\x2dfailed.slice'"), findings[0]!.message);
});

test('a slice named only by another slice is kept, which is how card-builder keeps card.slice', () => {
  const findings = leftoverFindings(
    snapshot({
      user: [
        record('card.slice', { fragmentPath: '', activeState: 'active', subState: 'active', slice: 'user.slice' }),
        record('card-builder.slice', {
          fragmentPath: '/home/ubuntu/.config/systemd/user/card-builder.slice',
          activeState: 'active',
          subState: 'active',
          slice: 'card.slice',
        }),
      ],
    }),
  );
  assert.deepEqual(findings, []);
});

test('a stopped slice that is still loaded is not running, so it is not reported', () => {
  // `systemctl stop` on a transient slice leaves it loaded but inactive; only an active one runs.
  const findings = leftoverFindings(
    snapshot({
      system: [
        ...snapshot().system,
        record('system-probe\\x2dfailed.slice', { fragmentPath: '', activeState: 'inactive', subState: 'dead', slice: 'system.slice' }),
      ],
    }),
  );
  assert.deepEqual(findings, []);
});

test('a snapshot that read no unit is a finding, never a pass', () => {
  const findings = leftoverFindings({ system: [], user: [], now: NOW });
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes('nothing was checked'), findings[0]!.message);
});
