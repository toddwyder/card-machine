import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { RECORDER_UNIT, REQUIRED_UNITS, UNITS_DIRECTORY, checkUnits, parseUnitText, valueOf } from './units.ts';

const repoRoot = join(import.meta.dirname, '..');
const cli = join(import.meta.dirname, 'units.ts');

const GOOD_SERVICE = `[Unit]
Description=test service
StartLimitIntervalSec=0
OnFailure=card-service-failed@%N.service

[Service]
Type=simple
ExecStart=/usr/local/bin/node index.ts
Restart=always
RestartSec=5
MemoryMax=1G

[Install]
WantedBy=default.target
`;

const GOOD_RECORDER = `[Unit]
Description=record a failure
StartLimitIntervalSec=0

[Service]
Type=oneshot
ExecStart=/usr/local/bin/node /usr/local/lib/card-service-failed.ts %i
MemoryMax=128M
`;

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'units-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, content: string) => {
    mkdirSync(join(root, UNITS_DIRECTORY, file, '..'), { recursive: true });
    writeFileSync(join(root, UNITS_DIRECTORY, file), content);
  };
  const writeAll = () => {
    write(RECORDER_UNIT, GOOD_RECORDER);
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

test('every checked-in server unit restarts itself and caps its memory', () => {
  assert.deepEqual(checkUnits(repoRoot), []);
});

test('the three server units this machine runs are checked in', () => {
  for (const unit of REQUIRED_UNITS) assert.ok(unit.endsWith('.service') || unit.endsWith('.conf'), unit);
  assert.deepEqual(checkUnits(repoRoot).filter(finding => finding.message.includes('is missing')), []);
});

test('a unit that gives up after repeated failures fails', t => {
  const f = fixture(t);
  f.writeAll();
  f.write('card-machine-mastra.service', GOOD_SERVICE.replace('StartLimitIntervalSec=0', 'StartLimitIntervalSec=30'));
  const findings = checkUnits(f.root);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, `${UNITS_DIRECTORY}/card-machine-mastra.service`);
  assert.ok(findings[0]!.message.includes('StartLimitIntervalSec'), findings[0]!.message);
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

test('a unit that keeps its failures to itself fails, because its restarts hide them', t => {
  const f = fixture(t);
  f.writeAll();
  f.write('card-machine-mastra.service', GOOD_SERVICE.replace('OnFailure=card-service-failed@%N.service\n', ''));
  const findings = checkUnits(f.root);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, `${UNITS_DIRECTORY}/card-machine-mastra.service`);
  assert.ok(findings[0]!.message.includes('OnFailure is missing'), findings[0]!.message);

  f.write('card-machine-mastra.service', GOOD_SERVICE.replace('OnFailure=card-service-failed@%N.service', 'OnFailure=notify@%n.service'));
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('OnFailure is notify@%n.service')));
});

test('a missing failure recorder fails, because nothing would write a crash loop down', t => {
  const f = fixture(t);
  f.writeAll();
  rmSync(join(f.root, UNITS_DIRECTORY, RECORDER_UNIT));
  const findings = checkUnits(f.root);
  assert.equal(findings.length, 1, JSON.stringify(findings));
  assert.ok(findings[0]!.message.includes('the failure recorder is missing'), findings[0]!.message);
});

test('a failure recorder that restarts itself, or runs unbounded, fails', t => {
  const f = fixture(t);
  f.writeAll();
  f.write(RECORDER_UNIT, GOOD_RECORDER.replace('Type=oneshot', 'Type=simple'));
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('Type is simple')));

  f.write(RECORDER_UNIT, GOOD_RECORDER.replace('MemoryMax=128M\n', ''));
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('MemoryMax is missing, so a broken recorder is unbounded')));

  f.write(RECORDER_UNIT, GOOD_RECORDER.replace('Type=oneshot', 'Type=oneshot\nRestart=always'));
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('Restart is always')));
});

test('the checked-in units give every credential a file systemd will find', () => {
  assert.deepEqual(checkUnits(repoRoot), []);
});
