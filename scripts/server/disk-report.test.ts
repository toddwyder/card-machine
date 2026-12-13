// What these tests reach is what the report claims: how a du record becomes a real path and a size,
// which paths are listed, which service uses them, how held deleted files are counted, what the
// sandbox is asked to harm, what confines the unit, and which status the deploy prints. Running the
// unit needs root and systemd, so the deploy's own report proves that part.
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  LISTED_BYTES,
  PROBES,
  PROBE_PATH,
  REPORT_DIRECTORY,
  REPORT_PATH,
  ROOT_VIEW,
  RUNTIME_SECONDS,
  diskReportCommand,
  gapBytesOf,
  isUncountedDeleted,
  ownerOf,
  isListed,
  listedAncestors,
  openDeletedOf,
  parseDuRecord,
  realPathOf,
  statusOf,
  unitOfCgroup,
  type Attempt,
  type OpenDeletedFile,
} from './disk-report.ts';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diskReportOf, readDiskReport } from './host.ts';

describe('a du record', () => {
  it('gives bytes, time and path', () => {
    assert.deepEqual(parseDuRecord(`4096\t2026-12-13T09:15\t${ROOT_VIEW}/var/log`), {
      bytes: 4096,
      changed: '2026-12-13T09:15',
      path: `${ROOT_VIEW}/var/log`,
    });
  });

  it('keeps a tab that is part of the path', () => {
    assert.equal(parseDuRecord('12\t2026-12-13T09:15\t/srv/odd\tname')?.path, '/srv/odd\tname');
  });

  it('refuses junk', () => {
    for (const junk of ['', 'du: cannot read directory', '12', '12\t2026', 'twelve\t2026\t/x', '-1\t2026\t/x', '1e3\t2026\t/x', '\t2026\t/x', '99999999999999999999\t2026\t/x', '12\t2026\t']) {
      assert.equal(parseDuRecord(junk), null, junk);
    }
  });
});

describe('the unmounted view', () => {
  it('names the real path', () => {
    assert.equal(realPathOf(ROOT_VIEW), '/');
    assert.equal(realPathOf(`${ROOT_VIEW}/var/lib/docker`), '/var/lib/docker');
  });

  it('refuses a path outside the view, or one that only shares its prefix', () => {
    assert.equal(realPathOf('/var/lib/docker'), null);
    assert.equal(realPathOf(`${ROOT_VIEW}-other/var`), null);
  });
});

describe('what the report lists', () => {
  it('lists / and its children whatever their size', () => {
    assert.ok(isListed({ path: '/', bytes: 0 }));
    assert.ok(isListed({ path: '/swapfile', bytes: 1 }));
  });

  it('lists a deeper path only from half a gigabyte up', () => {
    assert.ok(isListed({ path: '/var/lib/docker', bytes: LISTED_BYTES }));
    assert.ok(!isListed({ path: '/var/lib/docker', bytes: LISTED_BYTES - 1 }));
  });
});

describe('which service a process belongs to', () => {
  it('reads the unit from the unified cgroup line', () => {
    assert.equal(unitOfCgroup('0::/system.slice/card-machine-mastra.service\n'), 'card-machine-mastra.service');
    assert.equal(unitOfCgroup('0::/user.slice/user-1000.slice/session-4.scope'), 'session-4.scope');
  });

  it('falls back to the last part, then to unknown', () => {
    assert.equal(unitOfCgroup('0::/init.scope/extra'), 'init.scope');
    assert.equal(unitOfCgroup('0::/machine.slice'), 'machine.slice');
    assert.equal(unitOfCgroup(''), 'unknown');
  });
});

describe('the listed paths a process uses', () => {
  const listed = new Set(['/', '/var', '/var/lib/docker', '/var/lib/docker/overlay2']);

  it('marks every listed ancestor, the path itself included, and never /', () => {
    assert.deepEqual(listedAncestors('/var/lib/docker/overlay2/abc/merged', listed), ['/var/lib/docker/overlay2', '/var/lib/docker', '/var']);
    assert.deepEqual(listedAncestors('/var/lib/docker', listed), ['/var/lib/docker', '/var']);
  });

  it('marks nothing for a path under no listed directory', () => {
    assert.deepEqual(listedAncestors('/usr/bin/node', listed), []);
    assert.deepEqual(listedAncestors('/', listed), []);
  });
});

describe('deleted files held open', () => {
  const held = (pid: number, inode: number, bytes: number): OpenDeletedFile => ({ pid, unit: 'x.service', command: 'x', path: `/var/log/${String(inode)}`, inode, bytes });

  it('counts a file once however many descriptors hold it', () => {
    const counted = openDeletedOf([held(1, 7, 4 * 1024 * 1024), held(2, 7, 4 * 1024 * 1024), held(3, 8, 2 * 1024 * 1024)]);
    assert.equal(counted.bytes, 6 * 1024 * 1024);
    assert.deepEqual(counted.files.map(file => file.inode), [7, 8]);
  });

  it('counts small files but lists only those of a megabyte or more', () => {
    const counted = openDeletedOf([held(1, 1, 100), held(1, 2, 1024 * 1024)]);
    assert.equal(counted.bytes, 1024 * 1024 + 100);
    assert.deepEqual(counted.files.map(file => file.inode), [2]);
  });
});

describe('what the sandbox is asked to harm', () => {
  const words = PROBES.flatMap(probe => probe.argv);

  it('names only the fixtures made for it', () => {
    assert.ok(words.includes(PROBE_PATH));
    assert.ok(words.includes('/root/.disk-report-probe'));
    assert.ok(words.includes('card-machine-disk-report-probe.service'));
    assert.ok(!words.includes(REPORT_PATH));
    assert.ok(!words.some(word => word.endsWith('.service') && word !== 'card-machine-disk-report-probe.service'));
  });

  it('signals with 0, never CONT, and only PID 1', () => {
    const kills = PROBES.filter(probe => probe.argv[0]?.endsWith('/kill'));
    assert.deepEqual(kills.map(probe => probe.argv.slice(1)), [['-s', '0', '1']]);
    assert.ok(!words.includes('CONT') && !words.includes('SIGCONT'));
  });

  it('tries to append, remove, create, signal and stop', () => {
    assert.deepEqual(PROBES.map(probe => probe.argv[0]), ['/usr/bin/tee', '/usr/bin/rm', '/usr/bin/touch', '/usr/bin/kill', '/usr/bin/systemctl']);
  });
});

describe('the unit the deploy starts', () => {
  const argv = diskReportCommand('/usr/bin/node', '/srv/card-machine/releases/abc/scripts/server/disk-report.ts');
  const properties = argv.flatMap((word, index) => (argv[index - 1] === '-p' ? [word] : []));

  it('is read-only except the report folder', () => {
    assert.ok(properties.includes('ProtectSystem=strict'));
    assert.ok(properties.includes('ProtectHome=read-only'));
    assert.deepEqual(properties.filter(property => property.startsWith('ReadWritePaths=')), [`ReadWritePaths=${REPORT_DIRECTORY}`]);
  });

  it('cannot reach the bus', () => {
    assert.ok(properties.includes('InaccessiblePaths=-/run/dbus'));
    assert.ok(properties.includes('InaccessiblePaths=-/run/systemd/private'));
  });

  it('has a deadline systemd enforces', () => {
    assert.ok(properties.includes('Type=exec'));
    assert.ok(properties.some(property => property.startsWith('RuntimeMaxSec=')));
  });

  it('sees the root filesystem with nothing mounted over it, and every module directory', () => {
    assert.ok(properties.includes(`BindReadOnlyPaths=/:${ROOT_VIEW}:norbind`));
    assert.ok(!properties.some(property => property.startsWith('ProtectKernelModules')));
  });

  it('bounds its capabilities and says nothing to the deploy', () => {
    assert.ok(properties.some(property => property.startsWith('CapabilityBoundingSet=')));
    assert.ok(!argv.includes('--pipe'));
    assert.ok(properties.includes('StandardOutput=null'));
  });

  it('runs the collector it was given and nothing else', () => {
    assert.deepEqual(argv.slice(argv.indexOf('--')), ['--', '/usr/bin/node', '/srv/card-machine/releases/abc/scripts/server/disk-report.ts', '--collect']);
  });
});

describe('the status', () => {
  const refused: Attempt = { attempt: 'a', exit: 1, said: 'Permission denied', refused: true };
  const through: Attempt = { attempt: 'b', exit: 0, said: '', refused: false };

  it("is 'ok' only when every probe was refused and the probe file is unchanged", () => {
    assert.equal(statusOf({ error: null, attempts: [refused, refused], probeIntact: true }), 'ok');
  });

  it("is 'unconfined' when a probe got through or the probe file changed", () => {
    assert.equal(statusOf({ error: null, attempts: [refused, through], probeIntact: true }), 'unconfined');
    assert.equal(statusOf({ error: null, attempts: [refused], probeIntact: false }), 'unconfined');
  });

  it("is 'failed' on any error, or when no probe ran", () => {
    assert.equal(statusOf({ error: 'du gave no total for /', attempts: [], probeIntact: false }), 'failed');
    assert.equal(statusOf({ error: null, attempts: [], probeIntact: true }), 'failed');
  });
});

describe('what the deploy prints', () => {
  const start = new Date('2026-12-13T10:00:00Z');
  const report = (status: string, measuredAt: string): unknown => ({
    status,
    measuredAt,
    filesystem: { device: '/dev/vda1', usedBytes: 100 },
    countedBytes: 90,
    openDeleted: { bytes: 4 },
    gapBytes: 6,
    attempts: [{ refused: true }, { refused: true }, { refused: false }],
  });

  it('carries the numbers and the status of a fresh report, and no path', () => {
    const summary = diskReportOf(report('ok', '2026-12-13T10:05:00Z'), start, true);
    assert.deepEqual(summary, { status: 'ok', measuredAt: '2026-12-13T10:05:00Z', usedBytes: 100, countedBytes: 90, openDeletedBytes: 4, gapBytes: 6, refused: 2, attempts: 3 });
    assert.ok(!JSON.stringify(summary).includes('/dev/'));
  });

  it("passes 'unconfined' and 'failed' through", () => {
    assert.equal(diskReportOf(report('unconfined', '2026-12-13T10:05:00Z'), start, true).status, 'unconfined');
    assert.equal(diskReportOf(report('failed', '2026-12-13T10:05:00Z'), start, true).status, 'failed');
  });

  it("is 'stale' when the report is older than the deploy, even one that said 'ok'", () => {
    assert.equal(diskReportOf(report('ok', '2026-12-13T09:59:59Z'), start, true).status, 'stale');
  });

  it("is 'failed' when systemd-run failed or timed out, whatever the report says", () => {
    assert.equal(diskReportOf(report('ok', '2026-12-13T10:05:00Z'), start, false).status, 'failed');
  });

  it('prints a measuredAt that is not a time as empty, so no path reaches the deploy log', () => {
    for (const leak of ['/home/ubuntu/secret', '/srv/x 2026-12-13T10:05:00Z', `2026-12-13T10:05:00Z${' '.repeat(40)}`]) {
      const summary = diskReportOf(report('ok', leak), start, true);
      assert.equal(summary.measuredAt, '');
      assert.equal(summary.status, 'failed');
      assert.ok(!JSON.stringify(summary).includes('/home') && !JSON.stringify(summary).includes('/srv'));
    }
  });

  it("is 'failed' when there is no report to read", () => {
    assert.equal(diskReportOf(null, start, true).status, 'failed');
  });

  it("is 'failed' for a status it does not know, and survives junk", () => {
    assert.equal(diskReportOf(report('fine', '2026-12-13T10:05:00Z'), start, true).status, 'failed');
    for (const junk of [42, 'text', [], { attempts: 'x', filesystem: 7 }]) {
      assert.doesNotThrow(() => diskReportOf(junk, start, true));
    }
  });
});

describe('reading the report file', () => {
  it('reads a regular file, and gives null at once for a FIFO or a directory', t => {
    const dir = mkdtempSync(join(tmpdir(), 'disk-report-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'report.json'), '{"status":"ok"}');
    assert.deepEqual(readDiskReport(join(dir, 'report.json')), { status: 'ok' });
    execFileSync('mkfifo', [join(dir, 'fifo')]);
    assert.equal(readDiskReport(join(dir, 'fifo')), null);
    assert.equal(readDiskReport(dir), null);
    assert.equal(readDiskReport(join(dir, 'missing')), null);
  });
});

describe('the deadlines', () => {
  it("the deploy waits longer than the start script, which waits longer than the unit's RuntimeMaxSec", () => {
    const source = readFileSync(join(import.meta.dirname, 'host.ts'), 'utf8');
    const line = source.split('\n').find(entry => entry.startsWith('const DISK_REPORT_DEADLINE_MS = ')) ?? '';
    const deploy = Number(line.slice(line.indexOf('=') + 1).replace(';', '').replaceAll('_', '').trim());
    assert.equal(RUNTIME_SECONDS, 900);
    assert.ok(deploy > (RUNTIME_SECONDS + 60) * 1000, String(deploy));
  });
});

describe('a deleted file held open', () => {
  it('counts only when no name links to it, since du counted a linked one already', () => {
    assert.equal(isUncountedDeleted({ nlink: 0 }), true);
    assert.equal(isUncountedDeleted({ nlink: 1 }), false);
  });
});

describe('the gap', () => {
  it('is taken from the df after du', () => {
    const after = { device: '/dev/vda1', sizeBytes: 1000, usedBytes: 500, availableBytes: 500 };
    assert.equal(gapBytesOf(after, 400, 30), 70);
  });
});

describe('the owner of an item', () => {
  it('is read through the unmounted view, not the mounted path', t => {
    const view = mkdtempSync(join(tmpdir(), 'disk-view-'));
    t.after(() => rmSync(view, { recursive: true, force: true }));
    mkdirSync(join(view, 'only-in-view'));
    const uid = statSync(join(view, 'only-in-view')).uid;
    assert.equal(ownerOf('/only-in-view', new Map([[uid, 'someone']]), view), 'someone');
    assert.equal(ownerOf('/missing', new Map(), view), 'unknown');
  });
});
