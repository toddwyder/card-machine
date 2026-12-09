import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { REPAIR_DIRECTIVE, REQUIRED_UNITS, UNITS_DIRECTORY, checkUnits, parseUnitText, valueOf } from './units.ts';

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
LimitCORE=1
MemorySwapMax=0
KillMode=control-group

[Install]
WantedBy=default.target
`;

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'units-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const writeRaw = (file: string, content: string) => {
    mkdirSync(join(root, UNITS_DIRECTORY, file, '..'), { recursive: true });
    writeFileSync(join(root, UNITS_DIRECTORY, file), content);
  };
  // The proxy unit carries the one privileged line the box repairs itself with, and the gate requires
  // it, so every fixture that writes that unit gets it unless the test is about that line itself.
  const write = (file: string, content: string) =>
    writeRaw(
      file,
      file === 'card-machine-mastra.service' && !content.includes(REPAIR_DIRECTIVE)
        ? content.replace('[Service]\n', `[Service]\n${REPAIR_DIRECTIVE}\n`)
        : content,
    );
  const writeAll = () => {
    write('card-machine-run-view.service', GOOD_SERVICE);
    write('card-machine-mastra.service', GOOD_SERVICE);
    write(
      'actions.runner.toddwyder-card-machine.card-machine-vps.service.d/override.conf',
      GOOD_SERVICE.split('[Install]')[0]!.trimEnd() + '\n',
    );
  };
  return { root, write, writeRaw, writeAll };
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

test('a unit that can dump core or swap fails, and each message names the lines to add', t => {
  const f = fixture(t);
  f.writeAll();
  const cases: Array<[string, string, string]> = [
    ['LimitCORE=1\n', '', 'LimitCORE is missing'],
    ['LimitCORE=1', 'LimitCORE=0', 'LimitCORE is 0'],
    ['LimitCORE=1', 'LimitCORE=infinity', 'LimitCORE is infinity'],
    ['LimitCORE=1', 'LimitCORE=1:infinity', 'LimitCORE is 1:infinity'],
    ['LimitCORE=1', 'LimitCORE=1\nLimitCORE=infinity', 'LimitCORE is infinity'],
    ['LimitCORE=1', 'LimitCORE=1\nLimitCORE=', 'LimitCORE is empty'],
    ['MemorySwapMax=0\n', '', 'MemorySwapMax is missing'],
    ['MemorySwapMax=0', 'MemorySwapMax=infinity', 'MemorySwapMax is infinity'],
    ['MemorySwapMax=0', 'MemorySwapMax=0\nMemorySwapMax=1G', 'MemorySwapMax is 1G'],
  ];
  for (const [from, to, expected] of cases) {
    f.write('card-machine-run-view.service', GOOD_SERVICE.replace(from, to));
    const findings = checkUnits(f.root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.ok(findings[0]!.message.includes(expected), findings[0]!.message);
    assert.ok(findings[0]!.message.includes('LimitCORE=1 and MemorySwapMax=0'), findings[0]!.message);
  }
  f.write('card-machine-run-view.service', GOOD_SERVICE);

  f.write(
    'actions.runner.toddwyder-card-machine.card-machine-vps.service.d/override.conf',
    GOOD_SERVICE.split('[Install]')[0]!.replace('LimitCORE=1\n', ''),
  );
  assert.ok(checkUnits(f.root).some(finding => finding.message.includes('LimitCORE is missing')));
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

// A later merge could put anything behind a `+` and have root run it, which is the same power as
// installing a unit by hand. So the gate names the one line that may do it, by its whole text.
test('a privileged directive fails unless it is the pinned repair line in the proxy unit', t => {
  const f = fixture(t);
  f.writeAll();
  f.writeRaw('card-machine-mastra.service', GOOD_SERVICE.replace('ExecStart=', `ExecStartPre=+/bin/sh -c 'rm -rf /srv/card-machine'\nExecStart=`));
  const swapped = checkUnits(f.root);
  assert.ok(swapped.some(finding => finding.message.includes('runs it with privileges')), JSON.stringify(swapped));

  f.writeAll();
  f.writeRaw('card-machine-run-view.service', GOOD_SERVICE.replace('ExecStart=', `${REPAIR_DIRECTIVE}\nExecStart=`));
  const moved = checkUnits(f.root);
  assert.ok(moved.some(finding => finding.message.includes('runs it with privileges')), JSON.stringify(moved));

  f.writeAll();
  f.writeRaw('card-machine-mastra.service', GOOD_SERVICE);
  const absent = checkUnits(f.root);
  assert.ok(absent.some(finding => finding.message.includes('cannot repair its own deploy tool')), JSON.stringify(absent));
});

test('a unit that runs as root outright fails, because then every line it has runs as root', t => {
  const f = fixture(t);
  f.writeAll();
  f.write('card-machine-run-view.service', GOOD_SERVICE.replace('Type=simple', 'Type=simple\nUser=root'));
  const findings = checkUnits(f.root);
  assert.ok(findings.some(finding => finding.message.includes('runs the whole unit as root')), JSON.stringify(findings));
});

test('the checked-in units run as root only through the one repair line', () => {
  const findings = checkUnits(repoRoot).filter(finding => finding.message.includes('privileges') || finding.message.includes('as root'));
  assert.deepEqual(findings, []);
});
