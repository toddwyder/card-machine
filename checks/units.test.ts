import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { REQUIRED_UNITS, UNITS_DIRECTORY, checkUnits, parseUnitText, valueOf } from './units.ts';

const repoRoot = join(import.meta.dirname, '..');
const cli = join(import.meta.dirname, 'units.ts');

const GOOD_SERVICE = `[Unit]
Description=test service
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
ExecStart=/usr/local/bin/node index.ts
Restart=always
RestartSec=5
MemoryMax=1G
KillMode=control-group

[Install]
WantedBy=default.target
`;

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'units-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, content: string) => {
    mkdirSync(join(root, UNITS_DIRECTORY, file, '..'), { recursive: true });
    writeFileSync(join(root, UNITS_DIRECTORY, file), content);
  };
  const writeAll = () => {
    write('card-machine-run-view.service', GOOD_SERVICE);
    write('card-machine-mastra.service', GOOD_SERVICE);
    write(
      'actions.runner.toddwyder-card-machine.card-machine-vps.service.d/override.conf',
      GOOD_SERVICE.split('[Install]')[0]!.trimEnd() + '\n',
    );
  };
  return { root, write, writeAll };
}

test('reads sections, key=value lines and comments the way systemd does', () => {
  const entries = parseUnitText(`# a comment
; another
[Unit]
Description=test

[Service]
Environment=A=1
Environment=B=2
`);
  assert.equal(valueOf(entries, 'Unit', 'Description'), 'test');
  assert.equal(valueOf(entries, 'Service', 'Environment'), 'A=1');
  assert.equal(valueOf(entries, 'Service', 'Nope'), undefined);
  assert.equal(entries.filter(entry => entry.key === 'Environment').length, 2);
});

test('every checked-in server unit restarts itself, stops a loop, and caps its memory', () => {
  assert.deepEqual(checkUnits(repoRoot), []);
});

test('the three server units this machine runs are checked in', () => {
  for (const unit of REQUIRED_UNITS) assert.ok(unit.endsWith('.service') || unit.endsWith('.conf'), unit);
  assert.deepEqual(checkUnits(repoRoot).filter(finding => finding.message.includes('is missing')), []);
});

// The 5 Dec blind spot itself: with the limit off, a unit that can never start is restarted for
// ever and never reaches `failed`, so nothing on the box ever says so.
test('a unit that turns the start limit off fails, because a crash loop is then invisible', t => {
  const f = fixture(t);
  f.writeAll();
  f.write('card-machine-mastra.service', GOOD_SERVICE.replace('StartLimitIntervalSec=60', 'StartLimitIntervalSec=0'));
  const findings = checkUnits(f.root);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, `${UNITS_DIRECTORY}/card-machine-mastra.service`);
  assert.ok(findings[0]!.message.includes('turns systemd'), findings[0]!.message);
});

test('a start limit too short, or a burst that cannot be reached, fails', t => {
  const f = fixture(t);
  f.writeAll();
  f.write('card-machine-mastra.service', GOOD_SERVICE.replace('StartLimitIntervalSec=60\n', ''));
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('StartLimitIntervalSec is missing')));

  f.write('card-machine-mastra.service', GOOD_SERVICE.replace('StartLimitIntervalSec=60', 'StartLimitIntervalSec=30'));
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('StartLimitIntervalSec is 30')));

  f.write('card-machine-mastra.service', GOOD_SERVICE.replace('StartLimitBurst=5\n', ''));
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('StartLimitBurst is missing')));

  f.write('card-machine-mastra.service', GOOD_SERVICE.replace('StartLimitBurst=5', 'StartLimitBurst=2'));
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('StartLimitBurst is 2')));
});

test('a unit that does not restart, or waits ten seconds, fails', t => {
  const f = fixture(t);
  f.writeAll();
  f.write('card-machine-run-view.service', GOOD_SERVICE.replace('Restart=always', 'Restart=on-failure'));
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('Restart is on-failure')));

  f.write('card-machine-run-view.service', GOOD_SERVICE.replace('RestartSec=5', 'RestartSec=10'));
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('RestartSec is 10')));
});

test('a unit with no memory cap, or an infinite one, fails', t => {
  const f = fixture(t);
  f.writeAll();
  f.write('card-machine-run-view.service', GOOD_SERVICE.replace('MemoryMax=1G\n', ''));
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('MemoryMax is missing')));

  f.write('card-machine-mastra.service', GOOD_SERVICE.replace('MemoryMax=1G', 'MemoryMax=infinity'));
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('MemoryMax is infinity')));
});

test('a unit whose KillMode leaves children behind fails, because the unit can look up while dead', t => {
  const f = fixture(t);
  f.writeAll();
  // The runner's installer base unit carries exactly this, and it is how its listener outlived the
  // unit on 6 Dec: the unit went on answering `active` while every new listener hit a session
  // conflict, so the runner took no jobs for 14.5 hours and nothing said so.
  f.write('card-machine-run-view.service', GOOD_SERVICE.replace('KillMode=control-group', 'KillMode=process'));
  const findings = checkUnits(f.root);
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes('KillMode is process'), findings[0]!.message);

  f.write('card-machine-run-view.service', GOOD_SERVICE.replace('KillMode=control-group\n', ''));
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('KillMode is missing')));

  // mixed takes the cgroup on stop and leaves only the main process on a reload, which is enough.
  f.write('card-machine-run-view.service', GOOD_SERVICE.replace('KillMode=control-group', 'KillMode=mixed'));
  assert.deepEqual(checkUnits(f.root), []);
});

test('a service with no ExecStart fails, and a drop-in is not asked for one', t => {
  const f = fixture(t);
  f.writeAll();
  f.write('card-machine-mastra.service', GOOD_SERVICE.replace('ExecStart=/usr/local/bin/node index.ts\n', ''));
  const findings = checkUnits(f.root);
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes('ExecStart is missing'), findings[0]!.message);
});

test('a deleted server unit fails, and the command exits 1', t => {
  const f = fixture(t);
  f.writeAll();
  rmSync(join(f.root, UNITS_DIRECTORY, 'card-machine-mastra.service'));
  const findings = checkUnits(f.root);
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes('is missing'), findings[0]!.message);

  const result = spawnSync(process.execPath, [cli], { cwd: f.root, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('card-machine-mastra.service'), result.stderr);
});

test('a credential named without its .cred suffix fails, because systemd would load nothing', t => {
  const f = fixture(t);
  f.writeAll();
  f.write(
    'card-machine-mastra.service',
    GOOD_SERVICE.replace(
      'ExecStart=',
      'LoadCredentialEncrypted=linear-token:card-machine.linear-token\nExecStart=',
    ),
  );
  const findings = checkUnits(f.root);
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes('without the .cred suffix'), findings[0]!.message);

  f.write(
    'card-machine-mastra.service',
    GOOD_SERVICE.replace(
      'ExecStart=',
      'LoadCredentialEncrypted=linear-token:card-machine.linear-token.cred\nLoadCredentialEncrypted=hand-token:/etc/credstore.encrypted/card-machine.hand-token\nExecStart=',
    ),
  );
  assert.deepEqual(checkUnits(f.root), []);
});

test('the checked-in units give every credential a file systemd will find', () => {
  assert.deepEqual(checkUnits(repoRoot), []);
});
