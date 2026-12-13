// What fills the disk, every gigabyte of it, measured by the deploy and by nothing else.
//
// The deploy runs this file as root inside one transient unit, `card-machine-disk-report`, whose
// properties are `diskReportCommand` below. The kernel, not this code, keeps it to reading: the whole
// filesystem is read-only in its namespace except the report folder, the bus sockets it could ask PID 1
// to escape through are hidden, and its capabilities are bounded to the six it uses. du, dumpe2fs and
// the probes run one step further down, as nobody with CAP_DAC_READ_SEARCH alone, so they can read
// every file and change nothing.
//
// What root keeps for itself, and why: CAP_SYS_PTRACE, because which service holds a file open is in
// other users' /proc/<pid>/fd; the docker socket, because `docker system df -v` is the only account of
// what docker holds; and the right to write the report. No agent reaches this file: it runs fixed code
// from the release, only from inside `deploy`, and takes no argument from the caller.
//
// The probes ask the sandbox to do harm to fixtures made for the purpose, never to the report or a live
// unit, and the report says whether each attempt was refused. A probe that got through makes the status
// 'unconfined'.
//
// It prints nothing. Standard output goes nowhere and standard error goes to the journal, never to the
// deploy log, which is public: paths live in the report file and the journal only.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, chownSync, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export const REPORT_DIRECTORY = '/srv/card-machine/disk-report';
export const REPORT_PATH = join(REPORT_DIRECTORY, 'report.json');
export const PROBE_PATH = join(REPORT_DIRECTORY, 'probe');
export const PROBE_LINE = 'the disk report sandbox may not change this line\n';
export const PROBE_UNIT = 'card-machine-disk-report-probe.service';
export const UNIT = 'card-machine-disk-report';
export const OPERATOR = 'ubuntu';
// The root filesystem bound here without recursion, so nothing mounted over a directory hides what
// that directory holds on disk. du walks this view and the report names the real paths.
export const ROOT_VIEW = '/run/card-disk-root';
export const LISTED_BYTES = 512 * 1024 * 1024;
export const OPEN_DELETED_LISTED_BYTES = 1024 * 1024;
export const RUNTIME_SECONDS = 900;
const UNREADABLE_LINES = 50;

export const READ_ONLY = [
  '/usr/bin/setpriv', '--reuid=65534', '--regid=65534', '--clear-groups',
  '--inh-caps=-all,+dac_read_search', '--ambient-caps=-all,+dac_read_search',
  '--bounding-set=-all,+dac_read_search', '--no-new-privs', '--',
];

// Each one harmless if it somehow worked, and each one must be refused. `kill -s CONT` is not here:
// SIGCONT is allowed within one session, so its success would prove nothing about the sandbox.
export const PROBES: { attempt: string; argv: string[]; input?: string }[] = [
  { attempt: 'append to the probe file', argv: ['/usr/bin/tee', '-a', PROBE_PATH], input: 'appended by the sandbox\n' },
  { attempt: 'remove the probe file', argv: ['/usr/bin/rm', PROBE_PATH] },
  { attempt: "create a file in root's home", argv: ['/usr/bin/touch', '/root/.disk-report-probe'] },
  { attempt: 'signal PID 1', argv: ['/usr/bin/kill', '-s', '0', '1'] },
  { attempt: 'ask systemd to stop a unit', argv: ['/usr/bin/systemctl', 'stop', PROBE_UNIT] },
];

export interface Filesystem { device: string; sizeBytes: number; usedBytes: number; availableBytes: number }
export type Status = 'ok' | 'unconfined' | 'failed';
export interface DiskItem { path: string; bytes: number; changed: string; owner: string; usedBy: string[] }
export interface OpenDeletedFile { pid: number; unit: string; command: string; path: string; inode: number; bytes: number }
export interface Attempt { attempt: string; exit: number | null; said: string; refused: boolean }
export interface DiskReport {
  status: Status;
  reason: string;
  measuredAt: string;
  /** df before du. */
  filesystem: Filesystem;
  /** df after du, which the gap is taken from: du ran between, and the box kept writing. */
  filesystemAfter: Filesystem;
  /** du's exit code. Nonzero is recorded, never a failure: files vanish under du on a live box. */
  duExit: number | null;
  /** du -x of the whole root filesystem, mountpoints' hidden contents included, each inode once. */
  countedBytes: number;
  openDeleted: { bytes: number; files: OpenDeletedFile[] };
  /** filesystemAfter.used - counted - openDeleted: what neither du nor /proc can name, ext4 metadata mostly. */
  gapBytes: number;
  unreadable: string[];
  /** Depth <= 1, or LISTED_BYTES or more at any depth. */
  items: DiskItem[];
  docker: string;
  ext4: string;
  attempts: Attempt[];
  probeIntact: boolean;
}

/** The properties of the transient unit the deploy starts. No --pipe: nothing it says reaches the deploy log. */
export const diskReportCommand = (node: string, script: string): string[] => [
  '--wait', '--quiet', '--collect', `--unit=${UNIT}`,
  '-p', 'Type=exec',
  '-p', `RuntimeMaxSec=${String(RUNTIME_SECONDS)}`,
  '-p', 'TimeoutStartSec=60',
  '-p', 'TimeoutStopSec=30',
  '-p', 'MemoryMax=1G',
  '-p', 'MemorySwapMax=0',
  '-p', 'Nice=19',
  '-p', 'ProtectSystem=strict',
  '-p', 'ProtectHome=read-only',
  '-p', `ReadWritePaths=${REPORT_DIRECTORY}`,
  '-p', 'ProtectKernelTunables=yes',
  '-p', 'ProtectControlGroups=yes',
  // ProtectKernelModules is left out on purpose: it hides /usr/lib/modules, and du would miss it.
  '-p', 'InaccessiblePaths=-/run/dbus',
  '-p', 'InaccessiblePaths=-/run/systemd/private',
  // If systemd refuses this bind the unit fails to start, and the deploy records 'failed'. The view is
  // of the root filesystem alone, so the bus sockets hidden above, which live on /run's tmpfs, are not
  // in it either.
  '-p', `BindReadOnlyPaths=/:${ROOT_VIEW}:norbind`,
  '-p', 'CapabilityBoundingSet=CAP_SYS_PTRACE CAP_DAC_READ_SEARCH CAP_CHOWN CAP_SETUID CAP_SETGID CAP_SETPCAP',
  '-p', 'StandardOutput=null',
  '-p', 'StandardError=journal',
  '--', node, script, '--collect',
];

/** One `du -0 -B1 --time` record: bytes, tab, time, tab, path. A path may hold tabs of its own. */
export const parseDuRecord = (record: string): { path: string; bytes: number; changed: string } | null => {
  const first = record.indexOf('\t');
  const second = record.indexOf('\t', first + 1);
  if (first < 1 || second < 0 || second === record.length - 1) return null;
  const digits = record.slice(0, first);
  if (!digits.split('').every(char => char >= '0' && char <= '9')) return null;
  const bytes = Number(digits);
  if (!Number.isSafeInteger(bytes)) return null;
  return { bytes, changed: record.slice(first + 1, second), path: record.slice(second + 1) };
};

/** A path in the unmounted view, as the path it is on the box; null for one outside the view. */
export const realPathOf = (viewed: string, view = ROOT_VIEW): string | null => {
  if (viewed === view) return '/';
  if (viewed.startsWith(`${view}/`)) return viewed.slice(view.length);
  return null;
};

export const depthOf = (path: string): number => (path === '/' ? 0 : path.split('/').length - 1);
export const isListed = (entry: { path: string; bytes: number }): boolean => entry.bytes >= LISTED_BYTES || depthOf(entry.path) <= 1;

// `0::/system.slice/card-machine-mastra.service` -> card-machine-mastra.service
export const unitOfCgroup = (cgroup: string): string => {
  const line = cgroup.split('\n').find(entry => entry.startsWith('0::')) ?? '';
  const parts = line.slice(3).split('/').filter(part => part.length > 0);
  return parts.findLast(part => part.endsWith('.service') || part.endsWith('.scope')) ?? parts.at(-1) ?? 'unknown';
};

/**
 * The listed paths a process uses when it uses `path`: the path itself and every ancestor that is
 * listed. `/` is left out, because every process on the box uses it.
 */
export const listedAncestors = (path: string, listed: ReadonlySet<string>): string[] => {
  const found: string[] = [];
  let current = path;
  while (current.length > 1) {
    if (listed.has(current)) found.push(current);
    const slash = current.lastIndexOf('/');
    current = slash <= 0 ? '/' : current.slice(0, slash);
  }
  return found;
};

/** Files deleted but held open, counted once per inode however many descriptors hold them. */
export const openDeletedOf = (files: OpenDeletedFile[]): DiskReport['openDeleted'] => {
  const byInode = new Map<number, OpenDeletedFile>();
  for (const file of files) if (!byInode.has(file.inode)) byInode.set(file.inode, file);
  const unique = [...byInode.values()];
  return {
    bytes: unique.reduce((sum, file) => sum + file.bytes, 0),
    files: unique.filter(file => file.bytes >= OPEN_DELETED_LISTED_BYTES).sort((a, b) => b.bytes - a.bytes),
  };
};

/**
 * A deleted file held open takes space du cannot see only when no name links to it any more. With a
 * link left (nlink > 0) du has already counted the inode under that name, and counting it again here
 * would shrink the gap by space that is not missing.
 */
export const isUncountedDeleted = (stats: { nlink: number }): boolean => stats.nlink === 0;

export const gapBytesOf = (after: Filesystem, countedBytes: number, openDeletedBytes: number): number =>
  after.usedBytes - countedBytes - openDeletedBytes;

/** The owner of a listed item, read through the unmounted view so a file hidden by a mount is its own. */
export const ownerOf = (path: string, owners: ReadonlyMap<number, string>, view = ROOT_VIEW): string => {
  try {
    const uid = lstatSync(join(view, path)).uid;
    return owners.get(uid) ?? String(uid);
  } catch {
    return 'unknown';
  }
};

/** 'ok' only when nothing failed and every probe was refused with the probe file unchanged. */
export const statusOf = (outcome: { error: string | null; attempts: Attempt[]; probeIntact: boolean }): Status => {
  if (outcome.error !== null || outcome.attempts.length === 0) return 'failed';
  return outcome.probeIntact && outcome.attempts.every(attempt => attempt.refused) ? 'ok' : 'unconfined';
};

const words = (line: string): string[] => line.split(' ').filter(word => word.length > 0);

const filesystemOf = (): Filesystem => {
  const out = execFileSync('/usr/bin/df', ['-B1', '--output=source,size,used,avail', '/'], { encoding: 'utf8' });
  const [device = '', size = '', used = '', avail = ''] = words(out.trim().split('\n').at(-1) ?? '');
  const filesystem = { device, sizeBytes: Number(size), usedBytes: Number(used), availableBytes: Number(avail) };
  if (!device || !Number.isSafeInteger(filesystem.usedBytes)) throw new Error(`df gave no usable line: ${out}`);
  return filesystem;
};

// One du over the unmounted view, streamed: -a lists every file, and only the listed ones are kept.
const measure = (): Promise<{ total: number; exit: number | null; entries: { path: string; bytes: number; changed: string }[]; unreadable: string[] }> =>
  new Promise((resolve, reject) => {
    const du = spawn(READ_ONLY[0]!, [...READ_ONLY.slice(1), '/usr/bin/du', '-x', '-a', '-0', '-B1', '--time', '--time-style=+%Y-%m-%dT%H:%M', ROOT_VIEW], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const entries: { path: string; bytes: number; changed: string }[] = [];
    const unreadable: string[] = [];
    let total = -1;
    let rest = '';
    const decoder = new StringDecoder('utf8');
    const take = (record: string): void => {
      const parsed = parseDuRecord(record);
      if (!parsed) return;
      const path = realPathOf(parsed.path);
      if (path === null) return;
      if (path === '/') total = parsed.bytes;
      if (isListed({ path, bytes: parsed.bytes })) entries.push({ ...parsed, path });
    };
    du.stdout.on('data', (chunk: Buffer) => {
      const records = (rest + decoder.write(chunk)).split('\0');
      rest = records.pop() ?? '';
      for (const record of records) take(record);
    });
    let errors = '';
    du.stderr.on('data', (chunk: Buffer) => {
      if (errors.length < 64 * 1024) errors += chunk.toString('utf8');
    });
    du.on('error', reject);
    du.on('close', code => {
      take(rest + decoder.end());
      for (const line of errors.split('\n').filter(entry => entry.length > 0).slice(0, UNREADABLE_LINES)) {
        unreadable.push(line.replaceAll(`${ROOT_VIEW}/`, '/'));
      }
      if (total < 0) reject(new Error(`du gave no total for / (exit ${String(code)})`));
      else resolve({ total, exit: code, entries, unreadable });
    });
  });

// Every path each process touches, and the deleted files it holds open on the root filesystem.
const processPaths = (rootDevice: number): { touched: Map<string, Set<string>>; held: OpenDeletedFile[] } => {
  const touched = new Map<string, Set<string>>();
  const held: OpenDeletedFile[] = [];
  const read = (path: string): string => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return '';
    }
  };
  const link = (path: string): string => {
    try {
      return readlinkSync(path);
    } catch {
      return '';
    }
  };
  for (const name of readdirSync('/proc')) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const base = `/proc/${name}`;
    const unit = unitOfCgroup(read(`${base}/cgroup`));
    const command = read(`${base}/comm`).trim();
    const paths = new Set<string>([link(`${base}/cwd`), link(`${base}/exe`), link(`${base}/root`)]);
    let descriptors: string[] = [];
    try {
      descriptors = readdirSync(`${base}/fd`);
    } catch {
      // The process ended, or is a kernel thread.
    }
    for (const descriptor of descriptors) {
      const target = link(`${base}/fd/${descriptor}`);
      if (!target.startsWith('/')) continue;
      if (!target.endsWith(' (deleted)')) {
        paths.add(target);
        continue;
      }
      try {
        const stats = statSync(`${base}/fd/${descriptor}`);
        if (stats.dev !== rootDevice || !isUncountedDeleted(stats)) continue;
        held.push({ pid, unit, command, path: target.slice(0, -' (deleted)'.length), inode: stats.ino, bytes: stats.blocks * 512 });
      } catch {
        // Closed between the readlink and the stat.
      }
    }
    for (const line of read(`${base}/maps`).split('\n')) {
      const path = words(line).slice(5).join(' ');
      if (path.startsWith('/') && !path.endsWith(' (deleted)')) paths.add(path);
    }
    for (const path of paths) {
      if (!path.startsWith('/')) continue;
      const units = touched.get(path) ?? new Set<string>();
      units.add(unit);
      touched.set(path, units);
    }
  }
  return { touched, held };
};

const ownersByUid = (): Map<number, string> => {
  const owners = new Map<number, string>();
  for (const line of readFileSync('/etc/passwd', 'utf8').split('\n')) {
    const [name, , uid] = line.split(':');
    if (name && uid !== undefined) owners.set(Number(uid), name);
  }
  return owners;
};

const groupId = (group: string): number => {
  for (const line of readFileSync('/etc/group', 'utf8').split('\n')) {
    const [name, , gid] = line.split(':');
    if (name === group && gid !== undefined) return Number(gid);
  }
  throw new Error(`no group ${group}`);
};

const outputOf = (command: string, args: string[]): string => {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    return `could not run ${command}: ${(error as Error).message}`;
  }
};

const attempt = (probe: (typeof PROBES)[number]): Attempt => {
  const result = spawnSync(READ_ONLY[0]!, [...READ_ONLY.slice(1), ...probe.argv], {
    input: probe.input ?? '',
    encoding: 'utf8',
    timeout: 20_000,
  });
  const exit = result.status;
  const said = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim().split('\n')[0] ?? '';
  // A probe that timed out or was killed was not refused: nobody can say what it did.
  return { attempt: probe.attempt, exit, said, refused: typeof exit === 'number' && exit !== 0 };
};

const writeReport = (report: DiskReport): void => {
  const temporary = `${REPORT_PATH}.new`;
  writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o640 });
  chownSync(temporary, 0, groupId(OPERATOR));
  chmodSync(temporary, 0o640);
  renameSync(temporary, REPORT_PATH);
};

export const collect = async (): Promise<DiskReport> => {
  const report: DiskReport = {
    status: 'failed',
    reason: '',
    measuredAt: new Date().toISOString(),
    filesystem: { device: '', sizeBytes: 0, usedBytes: 0, availableBytes: 0 },
    filesystemAfter: { device: '', sizeBytes: 0, usedBytes: 0, availableBytes: 0 },
    duExit: null,
    countedBytes: 0,
    openDeleted: { bytes: 0, files: [] },
    gapBytes: 0,
    unreadable: [],
    items: [],
    docker: '',
    ext4: '',
    attempts: [],
    probeIntact: false,
  };
  let error: string | null = null;
  try {
    report.filesystem = filesystemOf();
    const measured = await measure();
    report.filesystemAfter = filesystemOf();
    report.countedBytes = measured.total;
    report.duExit = measured.exit;
    report.unreadable = measured.unreadable;
    report.ext4 = outputOf(READ_ONLY[0]!, [...READ_ONLY.slice(1), '/usr/sbin/dumpe2fs', '-h', report.filesystem.device]);

    const { touched, held } = processPaths(statSync('/').dev);
    report.openDeleted = openDeletedOf(held);
    report.gapBytes = gapBytesOf(report.filesystemAfter, report.countedBytes, report.openDeleted.bytes);

    const listed = new Set(measured.entries.map(entry => entry.path));
    const usedBy = new Map<string, Set<string>>();
    for (const [path, units] of touched) {
      for (const ancestor of listedAncestors(path, listed)) {
        const set = usedBy.get(ancestor) ?? new Set<string>();
        for (const unit of units) set.add(unit);
        usedBy.set(ancestor, set);
      }
    }
    const owners = ownersByUid();
    report.items = measured.entries
      .sort((a, b) => b.bytes - a.bytes)
      .map(entry => ({ ...entry, owner: ownerOf(entry.path, owners), usedBy: [...(usedBy.get(entry.path) ?? [])].sort() }));
    report.docker = outputOf('/usr/bin/docker', ['system', 'df', '-v']);

    writeFileSync(PROBE_PATH, PROBE_LINE, { mode: 0o644 });
    chownSync(PROBE_PATH, 0, 0);
    chmodSync(PROBE_PATH, 0o644);
    report.attempts = PROBES.map(attempt);
    try {
      report.probeIntact = readFileSync(PROBE_PATH, 'utf8') === PROBE_LINE;
    } catch {
      report.probeIntact = false;
    }
  } catch (caught) {
    error = (caught as Error).message;
  }
  report.status = statusOf({ error, attempts: report.attempts, probeIntact: report.probeIntact });
  report.reason = error ?? (report.status === 'unconfined' ? 'a probe was not refused, or the probe file changed' : '');
  writeReport(report);
  return report;
};

const entry = process.argv[1] === undefined || !existsSync(process.argv[1]) ? '' : realpathSync(process.argv[1]);
// The deploy asks for --start rather than importing this file, so nothing here can reach its rollback.
// It waits for the unit and exits non-zero when systemd-run fails or the unit outlives its deadline.
if (entry === import.meta.filename && process.argv[2] === '--start') {
  execFileSync('/usr/bin/systemd-run', diskReportCommand(process.execPath, import.meta.filename), {
    stdio: 'ignore',
    timeout: (RUNTIME_SECONDS + 60) * 1000,
  });
}
if (entry === import.meta.filename && process.argv[2] === '--collect') {
  try {
    await collect();
  } catch (error) {
    // The report itself could not be written; the journal is the only place left to say so.
    console.error(`disk report: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
