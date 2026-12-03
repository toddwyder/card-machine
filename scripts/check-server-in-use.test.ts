import assert from 'node:assert/strict';
import test from 'node:test';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildCleanScript } from './check-server-in-use.ts';
import { IN_USE_SPEC, evaluateServerState, formatDryRun, formatReport } from './server-in-use.ts';

const USER_UNIT_DIR = join(homedir(), '.config', 'systemd', 'user');

// The collector reports, for every worktree and scratch entry, when anything inside last changed and
// whether a process is working in it. A fixture written without them describes something old and idle.
const IDLE = { lastChangedMs: 0, processUses: false };

const withFacts = <T extends object>(entries: T[] | undefined): (T & typeof IDLE)[] =>
  (entries ?? []).map(entry => ({ ...IDLE, ...entry }));

function cleanSnapshot(overrides = {}) {
  const snapshot = {
    sessionKnown: true,
    activeCards: [],
    userUnits: [
      { name: 'julia-disk-check.service', load: 'loaded', active: 'active', sub: 'running' },
      { name: 'datasette-viewer.service', load: 'loaded', active: 'active', sub: 'running' },
      { name: 'julia-disk-check.timer', load: 'loaded', active: 'active', sub: 'waiting' },
      { name: 'dbus.service', load: 'loaded', active: 'active', sub: 'running' },
    ],
    systemUnits: [
      { name: 'tailscaled.service', load: 'loaded', active: 'active', sub: 'running' },
    ],
    processes: [
      { pid: 100, rssKb: 720000, cmd: 'node scripts/disk-check.ts', serviceUnit: 'julia-disk-check.service' },
      { pid: 101, rssKb: 120000, cmd: 'node dashboard/server.js', serviceUnit: 'card-machine-run-view.service' },
      { pid: 102, rssKb: 35000, cmd: 'datasette serve mastra.db', serviceUnit: 'datasette-viewer.service' },
      { pid: 103, rssKb: 7000, cmd: 'sshd: ubuntu@notty', serviceUnit: null },
    ],
    checkouts: [
      { path: '/home/ubuntu/card-machine', diskMb: 5000 },
      { path: '/home/ubuntu/julia-next', diskMb: 2450 },
      { path: '/home/ubuntu/home', diskMb: 20 },
    ],
    worktrees: [],
    scratchEntries: [
      { name: 'cards', path: '/home/ubuntu/.local/state/julia-scratch/cards', diskMb: 0 },
      { name: 'com.agilebits.op.1000', path: '/home/ubuntu/.local/state/julia-scratch/com.agilebits.op.1000', diskMb: 0 },
    ],
    scratchCards: [],
    builderArtifacts: [],
    oldRunEntries: [],
    mastracodeEntries: [
      { name: 'mastra.db', path: '/home/ubuntu/.local/share/mastracode/mastra.db', diskMb: 381 },
      { name: 'settings.json', path: '/home/ubuntu/.local/share/mastracode/settings.json', diskMb: 0 },
      { name: 'auth.json', path: '/home/ubuntu/.local/share/mastracode/auth.json', diskMb: 0 },
    ],
    homeExtras: [],
    ...overrides,
  };
  return {
    ...snapshot,
    worktrees: withFacts(snapshot.worktrees),
    scratchEntries: withFacts(snapshot.scratchEntries),
  };
}

function withOldSetupUnit() {
  return {
    userUnits: [
      ...cleanSnapshot().userUnits,
      { name: 'julia-old-address.service', load: 'loaded', active: 'active', sub: 'running' },
    ],
    unitFiles: {
      'julia-old-address.service': {
        file: join(USER_UNIT_DIR, 'julia-old-address.service'),
        WorkingDirectory: '/home/ubuntu/julia-dashboard',
        ExecStart: '/usr/bin/node server.js',
      },
    },
  };
}

function withStrayMastracodeFile() {
  return {
    mastracodeEntries: [
      ...cleanSnapshot().mastracodeEntries,
      { name: 'session-store.duckdb', path: '/home/ubuntu/.local/share/mastracode/session-store.duckdb', diskMb: 11, isDir: false },
    ],
  };
}

test('passes when the server holds only items in use right now', () => {
  const result = evaluateServerState(cleanSnapshot());
  assert.equal(result.ok, true);
  assert.equal(result.leftovers.length, 0);
  assert.match(formatReport(result), /Server in-use check: PASS/);
});

test('fails on leftover timer/service, failed unit, process, worktree, scratch, artifacts, and trace files', () => {
  const result = evaluateServerState(cleanSnapshot({
    userUnits: [
      ...cleanSnapshot().userUnits,
      { name: 'julia-hours.timer', load: 'loaded', active: 'active', sub: 'waiting' },
      { name: 'jul324-start-machine.service', load: 'loaded', active: 'failed', sub: 'failed' },
    ],
    processes: [
      ...cleanSnapshot().processes,
      { pid: 999, rssKb: 230000, cmd: 'node leftover-child.js', serviceUnit: 'card-run-jul-324-1.service' },
      { pid: 998, rssKb: 50000, cmd: 'command-code --yolo', serviceUnit: null },
    ],
    worktrees: [
      ...cleanSnapshot().worktrees,
      { path: '/home/ubuntu/.local/state/julia-scratch/cards/JUL-387', diskMb: 400 },
    ],
    scratchEntries: [
      ...cleanSnapshot().scratchEntries,
      { name: 'verify-julia', path: '/home/ubuntu/.local/state/julia-scratch/verify-julia', diskMb: 2200 },
    ],
    scratchCards: [
      { name: 'JUL-387', path: '/home/ubuntu/.local/state/julia-scratch/cards/JUL-387', diskMb: 400 },
    ],
    builderArtifacts: [
      { name: 'machine', path: '/home/ubuntu/julia-builder/.artifacts/machine', diskMb: 660 },
    ],
    oldRunEntries: [
      { name: 'state.db', path: '/home/ubuntu/julia-flow-repo/.artifacts/flow/state.db', diskMb: 8 },
      { name: 'trace.duckdb', path: '/home/ubuntu/julia-flow-repo/.artifacts/flow/trace.duckdb', diskMb: 2700 },
      { name: 'JUL-362', path: '/home/ubuntu/julia-flow-repo/.artifacts/flow/JUL-362', diskMb: 1 },
    ],
    mastracodeEntries: [
      ...cleanSnapshot().mastracodeEntries,
      { name: 'traces', path: '/home/ubuntu/.local/share/mastracode/traces', diskMb: 2000, isDir: true },
      { name: 'backup.duckdb', path: '/home/ubuntu/.local/share/mastracode/backup.duckdb', diskMb: 11, isDir: false },
    ],
    homeExtras: [
      { name: 'dist', path: '/home/ubuntu/dist', diskMb: 3 },
    ],
  }));

  assert.equal(result.ok, false);
  const kinds = new Set(result.leftovers.map(item => item.kind));
  assert.ok(kinds.has('user-unit'));
  assert.ok(kinds.has('process'));
  assert.ok(result.leftovers.some(item => item.pid === 999), 'a process a finished card run left behind is a leftover');
  const unowned = result.kept.find(item => item.pid === 998);
  assert.equal(unowned?.usedBy, 'Not started by the machine; it stops nothing it did not start');
  assert.ok(kinds.has('worktree'));
  assert.ok(kinds.has('scratch'));
  assert.ok(kinds.has('scratch-card'));
  assert.ok(kinds.has('builder-artifact'));
  assert.ok(kinds.has('old-run'));
  assert.ok(kinds.has('mastracode'));
  assert.ok(kinds.has('home-extra'));
  // Nothing reads the old workflow's run state, so every entry in it goes.
  assert.ok(result.leftovers.some(item => item.name.endsWith('/trace.duckdb')));
  // A folder a session may be writing into stays; the stray file beside it goes.
  assert.ok(result.kept.some(item => item.name.endsWith('/traces')));
  assert.ok(result.leftovers.some(item => item.name.endsWith('/backup.duckdb')));
  assert.match(formatReport(result), /Server in-use check: FAIL/);
});

test('allows an active card worktree and copy, but rejects inactive ones', () => {
  const result = evaluateServerState(cleanSnapshot({
    activeCards: ['JUL-410'],
    runs: [
      { card: 'JUL-410', status: 'running', ended: false },
      { card: 'JUL-387', status: 'success', ended: true },
    ],
    worktrees: [
      ...cleanSnapshot().worktrees,
      { path: '/home/ubuntu/.local/state/julia-scratch/cards/JUL-410', diskMb: 300 },
      { path: '/home/ubuntu/.local/state/julia-scratch/cards/JUL-387', diskMb: 300 },
    ],
    scratchCards: [
      { name: 'JUL-410', path: '/home/ubuntu/.local/state/julia-scratch/cards/JUL-410', diskMb: 300 },
      { name: 'JUL-387', path: '/home/ubuntu/.local/state/julia-scratch/cards/JUL-387', diskMb: 300 },
    ],
    oldRunEntries: [
      { name: 'JUL-410', path: '/home/ubuntu/julia-flow-repo/.artifacts/flow/JUL-410', diskMb: 2 },
      { name: 'JUL-387', path: '/home/ubuntu/julia-flow-repo/.artifacts/flow/JUL-387', diskMb: 2 },
    ],
  }));

  assert.equal(result.ok, false);
  assert.equal(result.leftovers.length, 2);
  assert.ok(result.leftovers.every(item => item.name.includes('JUL-387')));
  assert.ok(result.kept.some(item => item.name.includes('JUL-410')));
  // While a card runs nothing under the old run folder is deleted, whichever card wrote it.
  assert.ok(result.kept.some(item => item.kind === 'old-run'));
});

test('when the session record cannot be read, every card worktree, copy, run folder and potential card process is kept', () => {
  const result = evaluateServerState(cleanSnapshot({
    sessionKnown: false,
    sessionError: 'Connection refused',
    activeCards: [],
    processes: [
      ...cleanSnapshot().processes,
      { pid: 999, rssKb: 230000, cmd: 'command-code --yolo', serviceUnit: null },
    ],
    worktrees: [
      ...cleanSnapshot().worktrees,
      { path: '/home/ubuntu/.local/state/julia-scratch/cards/JUL-362', diskMb: 400 },
    ],
    scratchCards: [
      { name: 'JUL-362', path: '/home/ubuntu/.local/state/julia-scratch/cards/JUL-362', diskMb: 400 },
    ],
    oldRunEntries: [
      { name: 'state.db', path: '/home/ubuntu/julia-flow-repo/.artifacts/flow/state.db', diskMb: 1 },
      { name: 'trace.duckdb', path: '/home/ubuntu/julia-flow-repo/.artifacts/flow/trace.duckdb', diskMb: 900 },
      { name: 'JUL-362', path: '/home/ubuntu/julia-flow-repo/.artifacts/flow/JUL-362', diskMb: 4 },
    ],
  }));

  assert.equal(result.ok, false);
  assert.equal(result.sessionKnown, false);
  assert.equal(result.leftovers.length, 0);
  assert.ok(result.kept.some(item => item.name.includes('JUL-362') && item.kind === 'worktree'));
  assert.ok(result.kept.some(item => item.name.includes('JUL-362') && item.kind === 'scratch-card'));
  assert.ok(result.kept.some(item => item.name.includes('JUL-362') && item.kind === 'old-run'));
  assert.ok(result.kept.some(item => item.name.includes('command-code') && item.kind === 'process'));
  assert.ok(result.kept.some(item => item.name.includes('trace.duckdb') && item.kind === 'old-run'));
  assert.match(formatReport(result), /session record unreadable: Connection refused; preserving card work/);
});

test('when the session record cannot be read nothing counts as a leftover, so no cleanup can remove anything in use', () => {
  const result = evaluateServerState(cleanSnapshot({
    sessionKnown: false,
    sessionError: 'Connection refused',
    userUnits: [
      ...cleanSnapshot().userUnits,
      { name: 'julia-hours.timer', load: 'loaded', active: 'active', sub: 'waiting' },
      { name: 'jul324-start-machine.service', load: 'loaded', active: 'failed', sub: 'failed' },
    ],
    processes: [
      ...cleanSnapshot().processes,
      { pid: 999, rssKb: 230000, cmd: 'node stray-runner.js', serviceUnit: null },
    ],
    checkouts: [
      ...cleanSnapshot().checkouts,
      { path: '/home/ubuntu/julia-old', diskMb: 900 },
    ],
    scratchEntries: [
      ...cleanSnapshot().scratchEntries,
      { name: 'verify-julia', path: '/home/ubuntu/.local/state/julia-scratch/verify-julia', diskMb: 2200 },
    ],
    mastracodeEntries: [
      ...cleanSnapshot().mastracodeEntries,
      { name: 'traces', path: '/home/ubuntu/.local/share/mastracode/traces', diskMb: 2000, isDir: true },
      { name: 'backup.duckdb', path: '/home/ubuntu/.local/share/mastracode/backup.duckdb', diskMb: 11, isDir: false },
    ],
    homeExtras: [
      { name: 'dist', path: '/home/ubuntu/dist', diskMb: 3 },
    ],
  }));

  assert.equal(result.ok, false, 'an unreadable session record is still reported as a problem');
  assert.deepEqual(result.leftovers, []);
  assert.equal(result.kept.length > 0, true);
  assert.match(buildCleanScript(result), /Session record unreadable: keeping everything/);
});

test('keeps the memory recorder and the disk check as in-use units, even when a unit reports failed', () => {  const snapshot = cleanSnapshot({
    userUnits: [
      ...cleanSnapshot().userUnits,
      { name: 'memory-watch.service', load: 'loaded', active: 'active', sub: 'running' },
      { name: 'julia-disk-check.service', load: 'loaded', active: 'failed', sub: 'failed' },
    ],
    checkouts: [
      ...cleanSnapshot().checkouts,
      { path: '/home/ubuntu/card-machine', diskMb: 5000 },
      { path: '/home/ubuntu/Moneypenny', diskMb: 3200 },
    ],
  });

  const result = evaluateServerState(snapshot);

  assert.equal(result.ok, true);
  for (const name of ['memory-watch.service', 'julia-disk-check.service']) {
    assert.ok(
      result.kept.some(item => item.kind === 'user-unit' && item.name === name),
      `${name} must be kept in use`,
    );
  }
  for (const path of ['/home/ubuntu/card-machine', '/home/ubuntu/Moneypenny']) {
    assert.ok(result.kept.some(item => item.kind === 'checkout' && item.name === path), `${path} must be kept in use`);
  }
});

test('never deletes the unit file of a unit that is in the in-use list', () => {
  for (const name of ['memory-watch.service', 'julia-disk-check.service']) {
    assert.ok(IN_USE_SPEC.userUnits.has(name), `${name} must stay in the in-use list`);
    const script = buildCleanScript({ sessionKnown: true, activeCards: [], leftovers: [{ kind: 'user-unit', name }] });
    assert.doesNotMatch(script, /disable --now/, `${name} must not be disabled`);
    assert.doesNotMatch(script, new RegExp(`rm -f .*${name}`), `${name} unit file must not be removed`);
    assert.match(script, /refusing to delete protected unit/);
  }
});

test('a dry run lists kept services and what would be deleted, without cleaning', () => {
  const result = evaluateServerState(cleanSnapshot({
    userUnits: [
      ...cleanSnapshot().userUnits,
      { name: 'memory-watch.service', load: 'loaded', active: 'active', sub: 'running' },
      { name: 'julia-disk-check.service', load: 'loaded', active: 'active', sub: 'running' },
      { name: 'julia-hours.service', load: 'loaded', active: 'failed', sub: 'failed' },
    ],
  }));

  const report = formatDryRun(result, {
    freeBytes: 5_000_000_000,
    reclaim: [{ what: 'Docker build cache', sizeMb: 6000 }],
  });

  assert.match(report, /\[user-unit\] memory-watch\.service/);
  assert.match(report, /\[user-unit\] julia-disk-check\.service/);
  assert.match(report, /Would delete:/);
  assert.ok(report.includes('[user-unit] julia-hours.service: 0 MB disk'), report);
  assert.match(report, /\[reclaim\] Docker build cache: 6000 MB/);
  assert.match(report, /Free now: 5\.00 GB/);
  assert.match(report, /Projected free after this cleanup: 11\.00 GB/);
});

test('a service that runs from the old setup fails the check and is removed by the next cleanup', () => {
  const result = evaluateServerState(cleanSnapshot({
    systemUnits: [
      ...cleanSnapshot().systemUnits,
      { name: 'julia-hours.service', load: 'loaded', active: 'active', sub: 'running' },
    ],
    unitFiles: {
      'julia-hours.service': {
        file: '/etc/systemd/system/julia-hours.service',
        WorkingDirectory: '/home/ubuntu/julia-dashboard',
        ExecStart: '/usr/bin/node scripts/health.mjs',
      },
    },
  }));

  assert.equal(result.ok, false);
  const leftover = result.leftovers.find(item => item.kind === 'old-setup-unit')!;
  assert.equal(leftover.name, 'julia-hours.service');
  assert.equal(leftover.scope, 'system');
  assert.match(leftover.reason, /old setup \(\/home\/ubuntu\/julia-dashboard\)/);

  const script = buildCleanScript(result);
  assert.match(script, /sudo -n systemctl disable --now 'julia-hours\.service'/);
  assert.match(script, /sudo -n rm -f '\/etc\/systemd\/system\/julia-hours\.service'/);
});

test('a timer wakes a service that runs from the old setup, so an inactive service still fails', () => {
  const result = evaluateServerState(cleanSnapshot({
    systemUnits: [
      ...cleanSnapshot().systemUnits,
      { name: 'julia-dashboard-sweep.timer', load: 'loaded', active: 'active', sub: 'waiting' },
      { name: 'julia-dashboard-sweep.service', load: 'loaded', active: 'inactive', sub: 'dead' },
    ],
    enabledUnits: ['julia-dashboard-sweep.timer'],
    unitFiles: {
      'julia-dashboard-sweep.service': {
        file: '/etc/systemd/system/julia-dashboard-sweep.service',
        WorkingDirectory: '/home/ubuntu/julia-dashboard',
        ExecStart: '/usr/bin/node scripts/sweep.mjs',
      },
    },
  }));

  const caught = result.leftovers.filter(item => item.kind === 'old-setup-unit').map(item => item.name);
  assert.deepEqual(caught, ['julia-dashboard-sweep.service']);
});

test('units another card owns are kept even when they run from the old setup', () => {
  const result = evaluateServerState(cleanSnapshot({
    systemUnits: [
      ...cleanSnapshot().systemUnits,
      { name: 'julia-update-report.timer', load: 'loaded', active: 'active', sub: 'waiting' },
      { name: 'julia-update-report.service', load: 'loaded', active: 'inactive', sub: 'dead' },
    ],
    unitFiles: {
      'julia-update-report.service': {
        file: '/etc/systemd/system/julia-update-report.service',
        WorkingDirectory: '/home/ubuntu/julia-dashboard',
        ExecStart: '/usr/bin/node scripts/julia-agents.mjs -- node scripts/run-update-report.ts',
      },
    },
  }));

  assert.equal(result.leftovers.filter(item => /julia-update-report/.test(item.name)).length, 0);
  const kept = result.kept.filter(item => /julia-update-report/.test(item.name)).map(item => item.name);
  assert.deepEqual(kept.sort(), ['julia-update-report.service', 'julia-update-report.timer']);
});

test('a Mastra Code file a live session holds open is kept, and a stray one is not', async () => {
  const { openSync, closeSync, mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { homedir } = await import('node:os');
  const dir = mkdtempSync(join(homedir(), '.local', 'state', 'julia-scratch', 'held-'));
  const heldPath = join(dir, 'session-store.duckdb');
  writeFileSync(heldPath, 'open in this session');
  const strayPath = join(dir, 'leftover.duckdb');
  writeFileSync(strayPath, 'nobody holds this');
  const fd = openSync(heldPath, 'r');

  try {
    const evaluation = evaluateServerState({
      ...cleanSnapshot(),
      mastracodeEntries: [
        { name: 'session-store.duckdb', path: heldPath, diskMb: 11 },
        { name: 'leftover.duckdb', path: strayPath, diskMb: 5 },
      ],
    });
    const held = evaluation.kept.find(item => item.name === heldPath);
    assert.ok(held, 'the file a session holds open is kept');
    assert.match(held.usedBy, /holds this file open/);
    assert.equal(evaluation.leftovers.length, 1, 'the file nobody holds is the only leftover');
    assert.equal(evaluation.leftovers[0].name, strayPath);
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a unit the in-use list names is kept even while it still runs from an old folder', () => {
  const result = evaluateServerState(cleanSnapshot({
    userUnits: [
      ...cleanSnapshot().userUnits,
      { name: 'card-machine-run-view.service', load: 'loaded', active: 'active', sub: 'running' },
    ],
    unitFiles: {
      'card-machine-run-view.service': {
        file: '/home/ubuntu/.config/systemd/user/card-machine-run-view.service',
        WorkingDirectory: '/home/ubuntu/julia-dashboard',
        ExecStart: '/usr/local/bin/node node_modules/next/dist/bin/next start',
      },
    },
  }));

  assert.equal(result.leftovers.length, 0);
  assert.ok(result.kept.some(item => item.name === 'card-machine-run-view.service'));
  assert.equal(buildCleanScript(result), '');
});

test('a running card keeps its copy and worktree wherever the run put them', () => {
  const comment = 'nothing below the card folder is a leftover while that card runs';
  const result = evaluateServerState(cleanSnapshot({
    activeCards: ['JUL-417'],
    worktrees: [
      ...cleanSnapshot().worktrees,
      { path: '/home/ubuntu/.local/state/julia-scratch/cards/JUL-417/repo', diskMb: 620 },
    ],
    scratchEntries: [
      ...cleanSnapshot().scratchEntries,
      { name: 'remediation', path: '/home/ubuntu/.local/state/julia-scratch/remediation/JUL-417/build', diskMb: 410 },
    ],
  }));

  assert.equal(result.leftovers.length, 0, comment);
  assert.ok(result.kept.some(item => item.name.endsWith('/cards/JUL-417/repo')));
  assert.ok(result.kept.some(item => item.name.endsWith('/remediation/JUL-417/build')));
});

test('a leftover name is quoted, so it can never run a command', () => {
  const script = buildCleanScript({
    sessionKnown: true,
    activeCards: [],
    leftovers: [{ kind: 'home-extra', name: '/home/ubuntu/dist/$(id)`whoami`', diskMb: 3, reason: 'Stray build output' }],
  });

  assert.ok(script.includes("\nrm -rf '/home/ubuntu/dist/$(id)`whoami`'\n"), script);
  assert.doesNotMatch(script, /rm -rf (?!')[^\n]*\$\(id\)/);
});

test('a name with a single quote in it is escaped, not handed to the shell', () => {
  const script = buildCleanScript({
    sessionKnown: true,
    activeCards: [],
    leftovers: [{ kind: 'scratch', name: "/home/ubuntu/.local/state/julia-scratch/it's", diskMb: 1, reason: 'Leftover scratch' }],
  });

  assert.ok(script.includes(`\nrm -rf '/home/ubuntu/.local/state/julia-scratch/it'\\''s'\n`), script);
});

test('a folder is logged before it is removed, so its size and last change are still there to record', () => {
  const script = buildCleanScript({
    sessionKnown: true,
    activeCards: [],
    leftovers: [{ kind: 'scratch', name: '/home/ubuntu/.local/state/julia-scratch/card-jul-426-1795987619208', diskMb: 2500, reason: 'Leftover scratch' }],
  });
  const logAt = script.indexOf('deletions.log');
  const removeAt = script.indexOf("rm -rf '/home/ubuntu/.local/state/julia-scratch/card-jul-426-1795987619208'");
  assert.ok(logAt > -1, script);
  assert.ok(removeAt > -1, script);
  assert.ok(logAt < removeAt, 'the log line is written while the folder still exists');
  assert.ok(script.includes("'jul-426'"), 'the log line names the card the folder belongs to');
});

test('while a card runs, scratch folders and build output that carry no card name stay', () => {
  const result = evaluateServerState(cleanSnapshot({
    activeCards: ['JUL-417'],
    scratchEntries: [
      ...cleanSnapshot().scratchEntries,
      { name: 'dashboard-model-catalog-3f2a', path: '/home/ubuntu/.local/state/julia-scratch/dashboard-model-catalog-3f2a', diskMb: 20 },
    ],
    oldRunEntries: [
      ...cleanSnapshot().oldRunEntries,
      { name: 'archived-runs', path: '/home/ubuntu/julia-flow-repo/.artifacts/flow/archived-runs', diskMb: 2 },
    ],
    homeExtras: [{ name: 'dist', path: '/home/ubuntu/dist', diskMb: 30 }],
  }));

  assert.equal(result.leftovers.length, 0, JSON.stringify(result.leftovers));
  assert.ok(result.kept.some(item => item.name.endsWith('dashboard-model-catalog-3f2a')));
  assert.ok(result.kept.some(item => item.name.endsWith('/archived-runs')));
  assert.ok(result.kept.some(item => item.name === '/home/ubuntu/dist'));
});

test('a folder named like pr-42 is work, not an ended card run, so a running card keeps it', () => {
  const result = evaluateServerState(cleanSnapshot({
    activeCards: ['JUL-417'],
    runs: [
      { card: 'JUL-417', status: 'running', ended: false },
      { card: 'JUL-387', status: 'success', ended: true },
    ],
    scratchEntries: [
      ...cleanSnapshot().scratchEntries,
      { name: 'pr-42', path: '/home/ubuntu/.local/state/julia-scratch/pr-42', diskMb: 120 },
      { name: 'build-2', path: '/home/ubuntu/.local/state/julia-scratch/build-2', diskMb: 40 },
      // Shaped like a card name, but no run lists it, so it is a build's folder, not a finished card's.
      { name: 'NODE-22', path: '/home/ubuntu/.local/state/julia-scratch/NODE-22', diskMb: 40 },
      { name: 'JUL-387', path: '/home/ubuntu/.local/state/julia-scratch/cards/JUL-387', diskMb: 90 },
    ],
  }));

  assert.equal(result.leftovers.length, 1, JSON.stringify(result.leftovers));
  assert.equal(result.leftovers[0].name, '/home/ubuntu/.local/state/julia-scratch/cards/JUL-387');
});

test('the same folders are leftovers again once no card runs', () => {
  const result = evaluateServerState(cleanSnapshot({
    scratchEntries: [
      ...cleanSnapshot().scratchEntries,
      { name: 'dashboard-model-catalog-3f2a', path: '/home/ubuntu/.local/state/julia-scratch/dashboard-model-catalog-3f2a', diskMb: 20 },
    ],
    homeExtras: [{ name: 'dist', path: '/home/ubuntu/dist', diskMb: 30 }],
  }));

  assert.ok(result.leftovers.some(item => item.name.endsWith('dashboard-model-catalog-3f2a')));
  assert.ok(result.leftovers.some(item => item.name === '/home/ubuntu/dist'));
});

test('a failed unit found outside the home config folder is removed where it actually lives', () => {
  const result = evaluateServerState(cleanSnapshot({
    userUnits: [
      ...cleanSnapshot().userUnits,
      { name: 'jul-old-job.service', load: 'loaded', active: 'failed', sub: 'failed' },
    ],
    unitFiles: {
      'jul-old-job.service': {
        file: '/etc/systemd/user/jul-old-job.service',
        ExecStart: '/usr/bin/node /home/ubuntu/card-machine/scripts/x.mjs',
      },
    },
  }));

  const leftover = result.leftovers.find(item => item.name === 'jul-old-job.service');
  assert.equal(leftover?.file, '/etc/systemd/user/jul-old-job.service');
  // The user session lets go of the unit; root owns the file, so sudo removes it.
  assert.match(buildCleanScript(result), /sudo -n rm -f '\/etc\/systemd\/user\/jul-old-job\.service'/);
});

test('a worktree a running card made without its name in the path stays', () => {
  const result = evaluateServerState(cleanSnapshot({
    activeCards: ['JUL-417'],
    worktrees: [
      ...cleanSnapshot().worktrees,
      { path: '/home/ubuntu/wt-verify-1', diskMb: 200 },
    ],
  }));

  assert.equal(result.leftovers.length, 0, JSON.stringify(result.leftovers));
  assert.ok(result.kept.some(item => item.name === '/home/ubuntu/wt-verify-1'));
});

test('a Mastra Code database a live session writes is named in use, not left to a lucky file scan', () => {
  for (const name of ['mastra-vectors.db', 'mastra-vectors.db-wal', 'mastra-vectors.db-shm', 'observability.duckdb.wal']) {
    assert.ok(IN_USE_SPEC.mastracodeFixed.has(name), `${name} must be in use`);
  }
});

test('a drop-in that points at the old setup makes its unit a leftover, and the real file is the one removed', () => {
  const result = evaluateServerState(cleanSnapshot({
    userUnits: [
      ...cleanSnapshot().userUnits,
      { name: 'julia-old-address.service', load: 'loaded', active: 'active', sub: 'running' },
    ],
    unitFiles: {
      'julia-old-address.service': {
        file: join(USER_UNIT_DIR, 'julia-old-address.service'),
        ExecStart: '/usr/bin/node /home/ubuntu/card-machine/scripts/x.mjs',
        WorkingDirectory: '/home/ubuntu/julia-dashboard',
      },
    },
  }));

  const leftover = result.leftovers.find(item => item.kind === 'old-setup-unit');
  assert.ok(leftover, JSON.stringify(result.leftovers));
  assert.equal(leftover.file, join(USER_UNIT_DIR, 'julia-old-address.service'));
  const script = buildCleanScript(result);
  assert.ok(script.includes(`rm -f '${join(USER_UNIT_DIR, 'julia-old-address.service')}'`), script);
});

test('a unit a running card started stays while systemd runs it, and the run state it left goes', () => {
  const snapshot = {
    userUnits: [
      ...cleanSnapshot().userUnits,
      { name: 'julia-card-service.service', load: 'loaded', active: 'active', sub: 'running' },
    ],
    builderArtifacts: [
      { name: 'run-123', path: '/home/ubuntu/julia-builder/.artifacts/run-123', diskMb: 40 },
    ],
  };
  snapshot.userUnits.push({ name: 'julia-card-timer.service', load: 'loaded', active: 'inactive', sub: 'dead' });
  const running = evaluateServerState(cleanSnapshot({ ...snapshot, activeCards: ['JUL-417'] }));
  assert.equal(running.leftovers.length, 0, JSON.stringify(running.leftovers));
  assert.ok(running.kept.some(item => item.name === 'julia-card-timer.service'), 'a service its card has not started yet stays');
  assert.ok(running.kept.some(item => item.name === 'julia-card-service.service'));
  assert.ok(running.kept.some(item => item.name.endsWith('/run-123')));

  const idle = evaluateServerState(cleanSnapshot(snapshot));
  // The unit still runs, so it is in use whatever the card list says; stopping it would cut a live
  // service short. Its card's build output has nothing running it, so that goes.
  assert.equal(idle.leftovers.some(item => item.name === 'julia-card-service.service'), false);
  assert.equal(idle.kept.find(item => item.name === 'julia-card-service.service')?.usedBy, 'Running now; systemd reports it running');
  assert.ok(idle.leftovers.some(item => item.name.endsWith('/run-123')));
});

test('a unit that runs from the old setup is still stopped while no card runs', () => {
  const result = evaluateServerState(cleanSnapshot({
    userUnits: [
      ...cleanSnapshot().userUnits,
      { name: 'julia-old-address.service', load: 'loaded', active: 'active', sub: 'running' },
    ],
    unitFiles: {
      'julia-old-address.service': {
        file: join(USER_UNIT_DIR, 'julia-old-address.service'),
        ExecStart: '/usr/bin/node /home/ubuntu/julia-dashboard/server.js',
      },
    },
  }));

  assert.ok(result.leftovers.some(item => item.kind === 'old-setup-unit' && item.name === 'julia-old-address.service'));
});

test('a unit whose drop-in writes the old path in quotes still counts as the old setup', () => {
  const result = evaluateServerState(cleanSnapshot({
    userUnits: [
      ...cleanSnapshot().userUnits,
      { name: 'julia-old-address.service', load: 'loaded', active: 'active', sub: 'running' },
    ],
    unitFiles: {
      'julia-old-address.service': {
        file: join(USER_UNIT_DIR, 'julia-old-address.service'),
        WorkingDirectory: '"/home/ubuntu/julia-dashboard"',
      },
    },
  }));

  const leftover = result.leftovers.find(item => item.kind === 'old-setup-unit');
  assert.ok(leftover, JSON.stringify(result.leftovers));
  assert.match(leftover.reason, /julia-dashboard/);
});

test('a unit whose file the system folder owns is stopped by the system, not the user session', () => {
  const name = 'julia-old-address.service';
  const result = evaluateServerState(cleanSnapshot({
    userUnits: [
      ...cleanSnapshot().userUnits,
      { name, load: 'loaded', active: 'active', sub: 'running' },
    ],
    systemUnits: [
      ...cleanSnapshot().systemUnits,
      { name, load: 'loaded', active: 'active', sub: 'running' },
    ],
    unitFiles: {
      [name]: {
        file: '/etc/systemd/system/julia-old-address.service',
        scope: 'system',
        ExecStart: '/usr/bin/node /home/ubuntu/julia-dashboard/server.js',
      },
    },
  }));

  const leftover = result.leftovers.find(item => item.kind === 'old-setup-unit');
  assert.ok(leftover, JSON.stringify(result.leftovers));
  assert.equal(leftover.scope, 'system');
  const script = buildCleanScript(result);
  assert.match(script, /sudo -n systemctl disable --now 'julia-old-address\.service'/);
});

test('a cleanup whose session record cannot be read deletes nothing', () => {
  const script = buildCleanScript({
    activeCards: [],
    leftovers: [{ kind: 'scratch', name: '/home/ubuntu/.local/state/julia-scratch/ended', diskMb: 1, reason: 'Leftover scratch' }],
  });

  assert.doesNotMatch(script, /rm -rf/);
  assert.match(script, /Session record unreadable: keeping everything until it can be read/);
});

test('while a card runs, an old-setup unit is reported but not stopped', () => {
  const result = evaluateServerState(cleanSnapshot({
    ...withOldSetupUnit(),
    activeCards: ['JUL-417'],
    runs: [{ card: 'JUL-417', status: 'running', ended: false }],
  }));

  assert.equal(result.leftovers.length, 0, JSON.stringify(result.leftovers));
  assert.ok(result.kept.some(item => item.name === 'julia-old-address.service'), 'the unit waits for the card to finish');
  assert.doesNotMatch(buildCleanScript(result), /disable --now/);
});

test('while a card runs, a Mastra Code file a session has not opened yet stays', () => {
  const result = evaluateServerState(cleanSnapshot({
    ...withStrayMastracodeFile(),
    activeCards: ['JUL-417'],
    runs: [{ card: 'JUL-417', status: 'running', ended: false }],
  }));

  assert.equal(result.leftovers.length, 0, JSON.stringify(result.leftovers));
  assert.ok(result.kept.some(item => item.name === '/home/ubuntu/.local/share/mastracode/session-store.duckdb'));
});

test('old run state is a leftover once no card runs, and is what a cleanup removes', () => {
  const result = evaluateServerState(cleanSnapshot({
    oldRunEntries: [{ name: 'trace.duckdb.tmp', path: '/home/ubuntu/.artifacts/flow/trace.duckdb.tmp', diskMb: 12 }],
  }));

  assert.equal(result.leftovers.length, 1, JSON.stringify(result.leftovers));
  assert.equal(result.leftovers[0].kind, 'old-run');
  assert.match(buildCleanScript(result), /rm -rf '\/home\/ubuntu\/\.artifacts\/flow\/trace\.duckdb\.tmp'/);
});

test('a service the machine itself needs is never listed for removal, whatever its state', () => {
  const result = evaluateServerState(cleanSnapshot({
    systemUnits: [
      { name: 'apparmor.service', load: 'loaded', active: 'active', sub: 'running' },
      { name: 'blk-availability.service', load: 'loaded', active: 'inactive', sub: 'dead' },
      { name: 'apport.service', load: 'loaded', active: 'failed', sub: 'failed' },
    ],
  }));

  const machineUnits = result.leftovers.filter(item => !item.name.startsWith('julia-') && !item.name.includes('mastra'));
  assert.deepEqual(machineUnits, [], JSON.stringify(machineUnits));
});

test('a system unit a running card started is kept, and stopped once no card runs', () => {
  const name = 'julia-card-system.service';
  const snapshot = {
    systemUnits: [
      ...cleanSnapshot().systemUnits,
      { name, load: 'loaded', active: 'active', sub: 'running' },
    ],
    unitFiles: { [name]: { file: `/etc/systemd/system/${name}`, scope: 'system', ExecStart: '/usr/bin/node scripts/x.mjs' } },
  };

  const running = evaluateServerState(cleanSnapshot({
    ...snapshot,
    activeCards: ['JUL-417'],
    runs: [{ card: 'JUL-417', status: 'running', ended: false }],
  }));
  assert.equal(running.leftovers.length, 0, JSON.stringify(running.leftovers));
  assert.ok(running.kept.some(item => item.name === name));

  const idle = evaluateServerState(cleanSnapshot(snapshot));
  const leftover = idle.leftovers.find(item => item.name === name);
  assert.ok(leftover, JSON.stringify(idle.leftovers));
  assert.equal(leftover.kind, 'system-unit');
});

test('an old setup unit whose file sits in the system user folder asks root to remove it', () => {
  const name = 'julia-old-address.service';
  const result = evaluateServerState(cleanSnapshot({
    userUnits: [
      ...cleanSnapshot().userUnits,
      { name, load: 'loaded', active: 'active', sub: 'running' },
    ],
    unitFiles: {
      [name]: {
        file: `/etc/systemd/user/${name}`,
        scope: 'user',
        WorkingDirectory: '/home/ubuntu/julia-dashboard',
      },
    },
  }));

  const leftover = result.leftovers.find(item => item.name === name);
  assert.ok(leftover, JSON.stringify(result.leftovers));
  assert.equal(leftover.scope, 'user');
  const script = buildCleanScript(result);
  assert.match(script, /systemctl --user disable --now 'julia-old-address\.service'/);
  assert.doesNotMatch(script, /sudo -n systemctl --user/);
  assert.match(script, /sudo -n rm -f '\/etc\/systemd\/user\/julia-old-address\.service'/);
});

test('a unit in the in-use list is not removable even if the scan calls it a system leftover', () => {
  const script = buildCleanScript({
    sessionKnown: true,
    activeCards: [],
    leftovers: [{ kind: 'system-unit', name: 'tailscaled.service', reason: 'Not in active system unit allowlist' }],
  });

  assert.doesNotMatch(script, /disable --now 'tailscaled\.service'/);
  assert.doesNotMatch(script, /rm -f '\/etc\/systemd\/system\/tailscaled\.service'/);
  assert.match(script, /refusing to delete protected unit tailscaled\.service/);
});

test('a unit file in this account folder is removed without sudo', () => {
  const result = evaluateServerState(cleanSnapshot({
    ...withOldSetupUnit(),
  }));

  const script = buildCleanScript(result);
  assert.ok(script.includes(`rm -f '${join(USER_UNIT_DIR, 'julia-old-address.service')}'`), script);
  assert.ok(!script.includes(`sudo -n rm -f '${USER_UNIT_DIR}/`), script);
});

test('a unit whose file the scan could not find is removed from this account folder', () => {
  const script = buildCleanScript({
    sessionKnown: true,
    activeCards: [],
    leftovers: [{ kind: 'user-unit', name: 'julia-no-file.service', reason: 'Not in active user unit allowlist' }],
  });

  assert.match(script, /systemctl --user disable --now 'julia-no-file\.service'/);
  assert.ok(script.includes(`rm -f '${join(USER_UNIT_DIR, 'julia-no-file.service')}'`), script);
});

test('a system unit named as in use is not removed through its user twin', () => {
  const script = buildCleanScript({
    sessionKnown: true,
    activeCards: [],
    leftovers: [{ kind: 'user-unit', name: 'tailscaled.service', reason: 'Not in active user unit allowlist' }],
  });

  assert.doesNotMatch(script, /rm -f/);
  assert.match(script, /refusing to delete protected unit tailscaled\.service/);
});

test('a scratch folder touched in the last day is in use; the same folder untouched for longer is a leftover', () => {
  const now = Date.UTC(2026, 10, 30, 17, 0, 0);
  const entry = (lastChangedMs: number, processUses = false) => ({
    name: 'card-jul-426-1795987619208',
    path: '/home/ubuntu/.local/state/julia-scratch/card-jul-426-1795987619208',
    diskMb: 2500,
    isDir: true,
    lastChangedMs,
    processUses,
  });

  const fresh = evaluateServerState(cleanSnapshot({ scratchEntries: [entry(now - 60 * 60 * 1000)] }), { now });
  assert.equal(fresh.leftovers.length, 0, 'a folder worked in minutes ago is not a leftover');
  assert.match(String(fresh.kept.find(item => item.name.endsWith('card-jul-426-1795987619208'))?.usedBy), /Something inside changed in the last day/);

  const stale = evaluateServerState(cleanSnapshot({ scratchEntries: [entry(now - 3 * 24 * 60 * 60 * 1000)] }), { now });
  assert.equal(stale.leftovers.length, 1);
  assert.equal(stale.leftovers[0].kind, 'scratch');

  const worked = evaluateServerState(cleanSnapshot({ scratchEntries: [entry(now - 3 * 24 * 60 * 60 * 1000, true)] }), { now });
  assert.equal(worked.leftovers.length, 0, 'a folder a process is working in is never a leftover');

  const unreadable = evaluateServerState(cleanSnapshot({ scratchEntries: [{ ...entry(now - 3 * 24 * 60 * 60 * 1000), lastChangedMs: null, processUses: null }] }), { now });
  assert.equal(unreadable.leftovers.length, 0, 'a folder that cannot be inspected is kept');
});

const RUNNER_UNIT = 'actions.runner.toddwyder-card-machine.card-machine-vps.service';

const unitIn = (name: string, active: string | boolean, sub = 'running') => ({ name, load: 'loaded', active, sub });

const processIn = (serviceUnit: string | null, pid: number, cmd: string, rssKb = 50000) =>
  ({ pid, rssKb, cmd, serviceUnit });

// The snapshot taken on 3 Dec 2026, when the GitHub Actions runner was killed three times: systemd
// reports its unit running, and both of its processes carry that unit.
function runnerSnapshot() {
  return cleanSnapshot({
    systemUnits: [...cleanSnapshot().systemUnits, unitIn(RUNNER_UNIT, 'active')],
    processes: [
      ...cleanSnapshot().processes,
      processIn(RUNNER_UNIT, 628705, '/bin/bash /opt/card-machine/actions-runner/runsvc.sh', 4000),
      processIn(RUNNER_UNIT, 628715, '/opt/card-machine/actions-runner/bin/Runner.Listener run --startuptype service', 90000),
    ],
  });
}

test('a user unit the machine did not create is never stopped, and the reason says why', () => {
  const unit = 'someone-elses-agent.service';
  const result = evaluateServerState(cleanSnapshot({
    userUnits: [...cleanSnapshot().userUnits, unitIn(unit, 'active')],
  }));

  assert.equal(result.leftovers.some(item => item.name === unit), false);
  assert.equal(result.kept.find(item => item.name === unit)?.usedBy, 'Not a unit this machine creates; it stops nothing it did not start');
});

test('a process inside a service systemd is running is kept, and the reason names the unit', () => {
  const unit = 'build-agent.service';
  const result = evaluateServerState(cleanSnapshot({
    systemUnits: [...cleanSnapshot().systemUnits, unitIn(unit, 'active')],
    processes: [...cleanSnapshot().processes, processIn(unit, 4100, 'node agent.js')],
  }));

  const kept = result.kept.find(item => item.pid === 4100);
  assert.ok(kept, JSON.stringify(result.leftovers));
  assert.equal(kept.usedBy, `Runs inside ${unit}, which systemd reports running`);
  assert.equal(result.leftovers.some(item => item.kind === 'process'), false);
});

test('a process left by a finished card run is a leftover, whichever state its unit is in', () => {
  for (const active of ['failed', 'inactive']) {
    const unit = 'card-run-jul-420-1.service';
    const result = evaluateServerState(cleanSnapshot({
      userUnits: [...cleanSnapshot().userUnits, unitIn(unit, active, 'dead')],
      processes: [...cleanSnapshot().processes, processIn(unit, 4200, 'node stray.js')],
    }));

    assert.ok(result.leftovers.some(item => item.pid === 4200), `a process in an ${active} card-run unit is a leftover`);
  }
});

test('a process outside every unit, or in a unit the machine did not create, is kept with its reason', () => {
  const unit = 'someone-else.service';
  const result = evaluateServerState(cleanSnapshot({
    userUnits: [...cleanSnapshot().userUnits, unitIn(unit, 'failed', 'dead')],
    processes: [
      ...cleanSnapshot().processes,
      processIn(null, 4400, 'node stray.js'),
      processIn(unit, 4500, 'node other.js'),
    ],
  }));

  for (const pid of [4400, 4500]) {
    assert.equal(result.leftovers.some(item => item.pid === pid), false, `pid ${pid} is not the machine's to stop`);
    assert.equal(result.kept.find(item => item.pid === pid)?.usedBy, 'Not started by the machine; it stops nothing it did not start');
  }
});

test('a process whose unit is still activating is kept, because systemd is starting it', () => {
  const unit = 'starting-job.service';
  const result = evaluateServerState(cleanSnapshot({
    userUnits: [...cleanSnapshot().userUnits, unitIn(unit, 'activating', 'start')],
    processes: [...cleanSnapshot().processes, processIn(unit, 4300, 'node starting.js')],
  }));

  const kept = result.kept.find(item => item.pid === 4300);
  assert.ok(kept, JSON.stringify(result.leftovers));
  assert.equal(kept.usedBy, `Runs inside ${unit}, which systemd reports running`);
});

test('a killed process is written to the deletion log, with its name and a time, before it is killed', () => {
  const script = buildCleanScript({
    sessionKnown: true,
    activeCards: [],
    leftovers: [{ kind: 'process', name: '999 command-code --yolo', pid: 999, rssMb: 230, reason: 'Left behind by a finished card run' }],
  });

  const killAt = script.indexOf('kill -9 999');
  const logAt = script.lastIndexOf('python3 -c', killAt);
  assert.ok(logAt > -1, script);
  assert.ok(killAt > -1, script);
  assert.ok(logAt < killAt, 'the log line is written while the process still exists');

  const logged = script.slice(logAt, killAt);
  assert.ok(logged.includes('"at":stamp'), logged);
  assert.ok(logged.includes('"owner":"process"'), logged);
  assert.equal(logged.includes('"du","-sm"'), false, 'a process has no folder to measure');
  assert.ok(logged.includes(`'process 999 command-code --yolo' '230'`), 'the log line carries the pid, the command and the memory the process held');
});

test('the GitHub Actions runner stays: systemd reports its unit running, so both of its processes are kept', () => {
  const result = evaluateServerState(runnerSnapshot());

  assert.equal(result.leftovers.length, 0, JSON.stringify(result.leftovers));
  for (const pid of [628705, 628715]) {
    const kept = result.kept.find(item => item.pid === pid);
    assert.ok(kept, `pid ${pid} is kept`);
    assert.equal(kept.usedBy, `Runs inside ${RUNNER_UNIT}, which systemd reports running`);
  }
  assert.equal(buildCleanScript(result), '');
});

test('a card run\'s own unit is kept while systemd reports it running, even with no card listed as active', () => {
  const base = cleanSnapshot();
  // The moment a reader catches a stale heartbeat: the run's record looks dead, but its unit runs.
  const snapshot = cleanSnapshot({
    userUnits: [
      ...base.userUnits,
      { name: 'card-run-jul-440-1.service', active: 'active', sub: 'running' },
    ],
    processes: [
      ...base.processes,
      { pid: 440, cmd: 'node machine/card-run.ts', serviceUnit: 'card-run-jul-440-1.service' },
    ],
    activeCards: [],
  });

  const result = evaluateServerState(snapshot);

  const unit = result.kept.find(item => item.kind === 'user-unit' && item.name === 'card-run-jul-440-1.service');
  assert.ok(unit, JSON.stringify(result.leftovers));
  assert.equal(unit.usedBy, 'Running now; systemd reports it running');
  assert.equal(result.leftovers.some(item => item.name === 'card-run-jul-440-1.service'), false);
  assert.equal(buildCleanScript(result).includes('card-run-jul-440-1.service'), false);
});

test('a worktree touched in the last day is not removed while someone is working in it', () => {
  const now = Date.UTC(2026, 10, 30, 17, 0, 0);
  const wt = (lastChangedMs: number) => ({
    path: '/home/ubuntu/.local/state/julia-scratch/card-trace-retention',
    diskMb: 900,
    lastChangedMs,
    processUses: false,
  });

  const fresh = evaluateServerState(cleanSnapshot({ worktrees: [...cleanSnapshot().worktrees, wt(now - 5 * 60 * 1000)] }), { now });
  assert.equal(fresh.leftovers.some(item => item.kind === 'worktree'), false);
  assert.match(String(fresh.kept.find(item => item.name.endsWith('card-trace-retention'))?.usedBy), /Something inside changed in the last day/);

  const stale = evaluateServerState(cleanSnapshot({ worktrees: [...cleanSnapshot().worktrees, wt(now - 8 * 24 * 60 * 60 * 1000)] }), { now });
  assert.ok(stale.leftovers.some(item => item.kind === 'worktree' && item.name.endsWith('card-trace-retention')));
});
