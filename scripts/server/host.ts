// The one privileged thing on this box, and the reason a live service can be replaced only by a
// merge to main.
//
// Until now the proxy ran `machine/mastra-server.ts` out of /home/ubuntu/card-machine, which ubuntu
// can write. So the deploy job did not need root to replace the serving code: it needed one write.
// The same was true of mission control, whose `.next` output was built in that checkout. Removing
// ubuntu's sudo would have closed none of that.
//
// So the code a service runs comes from here instead:
//
//   git fetch -> assert the sha is the tip of origin/main -> export that tree to a fresh directory
//   -> build it as the service user -> lock the tree to root -> install the units -> restart
//
// Afterwards the running code is root-owned, the deploy job cannot write it, and the only input is a
// commit on the public repository. ubuntu holds one sudoers rule, for this file, and nothing else.
//
// Installed as /usr/local/sbin/card-machine-host (root:root 0755) by scripts/server/provision-host.ts.
// The file behind that shim, /usr/local/lib/card-machine/host.ts, is a fixed loader: it runs the copy
// of this file inside the release `current` names, so the privileged code is always the commit that is
// serving. A merge to main is the only thing that can change what root does here, and it changes it on
// the next deploy instead of one deploy late. scripts/server/loader.ts is the loader.
// On 7 Dec the installed file was the 19599 byte tool from a September release, so the release prune
// merged in #128 could never run and six releases filled the disk to 90%. That is the class this
// change closes: a tool that has to replace itself, with nothing else allowed to replace it.
// Run by .github/workflows/deploy-mission-control.yml as `sudo card-machine-host deploy`.
//
// Every verb takes a fixed shape. There is no shell in the path: the arguments are a list, the units
// are named in this file, and a name outside that list is refused before anything runs.

import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BreakGlassReport } from './break-glass.ts';
// The installed host tool is this one file: install-tool.ts copies it to /usr/local/lib/card-machine
// and the loader asks it --handshake before trusting a release payload. A static import of a sibling
// module would make every one of those copies fail to load, so the two that need the release's own
// tree (the sealed handoff and the Executor accounts) are imported where they are used, after the
// handshake has been answered.

export const REPOSITORY_URL = 'https://github.com/toddwyder/card-machine.git';
export const MIRROR = '/opt/card-machine/git/card-machine.git';
export const RELEASES = '/srv/card-machine';
export const CURRENT = join(RELEASES, 'current');
export const SERVICE_USER = 'card-machine';
export const VIEW_USER = 'card-view';
export const VIEW_HOME = '/home/card-view';
export const SYSTEMD = '/etc/systemd/system';
// By full path, every time: a child may be given its own PATH, and a name looked up in it is a name
// this file does not control. The first deploy of the release path died here — `spawn runuser
// ENOENT` — having built the whole release and stopped one step short of publishing it.
export const RUNUSER = '/usr/sbin/runuser';
// Where this file is installed, and the one name the sudoers rule may match. Both live here so the
// provisoner, the tool and the lockdown agree on them.
export const HOST_TOOL = '/usr/local/sbin/card-machine-host';
export const LOCKDOWN_FILE = '/etc/sudoers.d/90-cloud-init-users';
// Asked of any file before it is run in a place a bad file would be fatal: it prints `ok` only if the
// file parses, resolves its imports and reaches its top level. The loader asks the payload, the
// repair step asks the loader, and `verify` asks the installed tool through the shim.
export const HANDSHAKE = '--handshake';
export const PROXY_UNIT = 'card-machine-mastra.service';
export const VIEW_UNIT = 'card-machine-run-view.service';

// The units this file may act on. A restart of one of these is a deploy; anything else is not this
// file's business, and `restart sshd` or `restart some-new-thing` never reaches systemctl.
export const LIVE_UNITS = [PROXY_UNIT, VIEW_UNIT];
// Every command ubuntu's one card-machine sudoers rule names: provision-host.ts writes the rule from it,
// and break-glass.ts holds ubuntu's effective grant to it.
export const HOST_SUDO_COMMANDS = ['deploy', 'verify', ...LIVE_UNITS.map(unit => `restart ${unit}`), ...LIVE_UNITS.map(unit => `status ${unit}`)].map(verb => `${HOST_TOOL} ${verb}`);


export const USAGE = `usage: card-machine-host deploy
       card-machine-host restart <${LIVE_UNITS.join('|')}>
       card-machine-host status <${LIVE_UNITS.join('|')}>
       card-machine-host verify
       card-machine-host ${HANDSHAKE}`;

export class Refusal extends Error {
  readonly status = 64;
}

const refuse = (reason: string): never => {
  throw new Refusal(reason);
};

const HEX_DIGITS = '0123456789abcdef';

// A sha from the log, and nothing else: it becomes a directory name and two git arguments.
export const isCommitSha = (value: string): boolean =>
  value.length === 40 && value.split('').every(character => HEX_DIGITS.includes(character));

export const isLiveUnit = (value: string): boolean => LIVE_UNITS.includes(value);

export const releaseDirectory = (sha: string): string => {
  if (!isCommitSha(sha)) refuse(`not a commit sha: ${sha}`);
  return join(RELEASES, 'releases', sha);
};

/**
 * Remove every release that is neither serving nor the one a failed deploy would return to.
 *
 * A release is about three gigabytes and keeping every one filled the disk after four merges; the
 * deploy job is now the only way anything reaches the box, so a full disk is a box nobody can
 * update. There is deliberately no "keep the newest few" rule: the newest directory can be a
 * half-built release from a deploy that died, and keeping that instead of the release the last
 * deploy published would leave a fallback that cannot serve.
 */
export const pruneReleases = (
  keep: string[],
  directories: string[],
  remove: (path: string) => void = path => rmSync(path, { recursive: true, force: true }),
): string[] => {
  const spare = new Set(
    keep
      .map(name => name.replaceAll(`${RELEASES}/releases/`, '').replaceAll(`${RELEASES}/`, ''))
      // The first deploy on a box has no release to go back to, and an empty name is not a spare.
      .filter(name => name.length > 0),
  );
  const doomed = directories
    .map(name => name.replaceAll(`${RELEASES}/releases/`, ''))
    .filter(name => isCommitSha(name) && !spare.has(name));
  for (const name of doomed) remove(join(RELEASES, 'releases', name));
  return doomed;
};

const run = (command: string, args: string[], options: { user?: string; cwd?: string; env?: Record<string, string> } = {}): string => {
  const result = execFileSync(options.user ? RUNUSER : command, options.user ? ['-u', options.user, '--', command, ...args] : args, {
    cwd: options.cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // A build says a great deal and a release tree is not small: the default megabyte is a ceiling
    // this file should not have. Nothing above is kept alive by it; the buffer grows as it is read.
    maxBuffer: 64 * 1024 * 1024,
    env: options.env ? { ...process.env, ...options.env } : process.env,
  });
  return result.trim();
};

// The checkout the deploy job works in is the operator's; it is not an input to what runs. The mirror
// is root's, fetched from the public repository with no credentials, and only its origin/main is ever
// read: a branch a builder pushed is not something a live service will run.
export const fetchMainTip = (): string => {
  if (!existsSync(MIRROR)) {
    mkdirSync(join(MIRROR, '..'), { recursive: true });
    run('git', ['init', '--bare', '--quiet', MIRROR]);
  }
  run('git', ['--git-dir', MIRROR, 'config', 'remote.origin.url', REPOSITORY_URL]);
  run('git', ['--git-dir', MIRROR, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
  run('git', ['--git-dir', MIRROR, 'fetch', '--quiet', '--prune', 'origin']);
  const sha = run('git', ['--git-dir', MIRROR, 'rev-parse', 'refs/remotes/origin/main']);
  if (!isCommitSha(sha)) refuse(`origin/main did not resolve to a commit: ${sha}`);
  return sha;
};

// The installed tool is a loader, not a copy of this file, so the deploy does not install itself.
// scripts/server/loader.ts sits at SELF_PATH and runs the copy of this file inside the release
// `current` names. That is what makes a fix reach the box: the loader always runs the tool main has,
// so a merge that changes this file changes what the next deploy does.
//
// What the deploy still has to prove is that the payload it is about to publish can start, because
// the loader will run it on the next deploy and a payload that cannot reach its top level would leave
// the box unable to deploy at all. The release's own copy is asked the same question the loader asks.
export const SELF_PATH = '/usr/local/lib/card-machine/host.ts';
export const LOADER_SOURCE = 'scripts/server/loader.ts';
export const LOADER_PAYLOAD = 'scripts/server/host.ts';

export const assertPayloadAnswers = (release: string, node: string = process.execPath): void => {
  const payload = join(release, LOADER_PAYLOAD);
  if (!existsSync(payload)) refuse(`${release} has no ${LOADER_PAYLOAD}, so there is nothing for the loader to run`);
  // A payload that exits non-zero never reaches the comparison: `run` throws with the child's own
  // error, which says nothing about which release it came from. Both outcomes are the same refusal.
  const answer = ((): string => {
    try {
      return run(node, [payload, HANDSHAKE]);
    } catch (error) {
      return refuse(`the deploy tool in ${release} did not answer ${HANDSHAKE}: ${(error as Error).message}`);
    }
  })();
  if (answer !== 'ok') refuse(`the deploy tool in ${release} answered "${answer}", not ok`);
};

// The tree, without the parts that are a build rather than source: .git is the mirror's, and
// node_modules and .next are made in the release by the build step.
//
// Straight through `sh`, never through a buffer: a repository is bigger than the pipe a child is
// given in memory, and the first live deploy died in `git archive` with ENOBUFS after reading a
// single megabyte of tar. A pipe between the two carries whatever the tree is.
export const exportTree = (sha: string, destination: string, mirror: string = MIRROR): void => {
  mkdirSync(destination, { recursive: true });
  run('sh', ['-c', 'git --git-dir "$1" archive --format=tar "$2" | tar -x -C "$3"', 'export-tree', mirror, sha, destination]);
};

// A unit is started from a file whose content decides what runs as root and which keys it may read.
// So the file is installed from the release, never handed in by the caller: the caller says "deploy",
// and what gets installed is whatever the merged commit contains.
export const unitFileOf = (sha: string, unit: string): string => {
  if (!isLiveUnit(unit)) refuse(`not a unit this file installs: ${unit}`);
  return join(releaseDirectory(sha), 'scripts', 'server', 'units', unit);
};

const installUnit = (sha: string, unit: string): void => {
  const source = unitFileOf(sha, unit);
  if (!existsSync(source)) refuse(`the release has no ${unit} at ${source}`);
  const text = readFileSync(source, 'utf8');
  if (!text.includes('[Service]')) refuse(`${unit} in the release has no [Service] section`);
  const target = join(SYSTEMD, unit);
  const temporary = `${target}.new`;
  writeFileSync(temporary, text, { mode: 0o644 });
  chmodSync(temporary, 0o644);
  renameSync(temporary, target);
};

// The two questions the deploy has to answer after it restarts: is the proxy answering as the commit
// that was published, and is mission control serving the build that was built. Both are asked over
// HTTP, because a unit that is `active` may be a unit that never bound its port.
//
// The pause between attempts is `sleep`, not a timer: this file is a command that runs to completion,
// and the machine keeps no timer it does not need. Nothing else runs while it waits.
const pause = (): void => {
  execFileSync('sleep', ['1']);
};

const waitFor = async <T>(attempts: number, attempt: () => Promise<T>): Promise<T> => {
  let lastError: unknown;
  for (let index = 0; index < attempts; index += 1) {
    try {
      return await attempt();
    } catch (error) {
      lastError = error;
      pause();
    }
  }
  throw lastError;
};

const getJson = async (url: string, headers: Record<string, string> = {}): Promise<unknown> => {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`${url} answered ${String(response.status)}`);
  return response.json();
};

const unitValue = (unit: string, property: string): string =>
  run('systemctl', ['show', unit, `-p`, property, '--value']).trim();

// A new proxy that cannot answer would take the operator's own session with it, because that session
// is a model call through 4477. So the release proxy is started beside the live one on a port nobody
// uses, asked the two questions that matter, and stopped before the live unit is touched. Its
// credentials are the live unit's, read by systemd and handed to this child, so it is the same key
// without a second copy on disk.
const SMOKE_PORT = 4480;
const PROXY_CREDENTIALS = '/run/credentials/card-machine-mastra.service';

const smokeReleaseProxy = async (release: string, sha: string): Promise<void> => {
  // `runuser` rather than spawn's `user` option: uid switching here has to look like every other
  // step in this file, and it is the only one this box allows. It also means the child is a group:
  // killing just `runuser` would leave node holding the port, which is the incident this class is.
  const child = spawn(RUNUSER, ['-u', SERVICE_USER, '--', '/usr/local/bin/node', join(release, 'machine', 'mastra-server.ts')], {
    cwd: release,
    detached: true,
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/home/card-machine',
      NODE_ENV: 'production',
      CREDENTIALS_DIRECTORY: PROXY_CREDENTIALS,
      MASTRA_SERVER_HOST: '127.0.0.1',
      MASTRA_SERVER_PORT: String(SMOKE_PORT),
    },
    stdio: 'ignore',
  });
  try {
    const url = `http://127.0.0.1:${String(SMOKE_PORT)}`;
    const revision = await waitFor(20, async () => String(((await getJson(`${url}/revision`)) as { revision?: string }).revision ?? ''));
    if (revision !== sha) refuse(`the release proxy answers as ${revision}, built ${sha}`);
    const handToken = readFileSync(join(PROXY_CREDENTIALS, 'hand-token'), 'utf8').trim();
    // `/v1/models` costs no tokens upstream and is the same route an agent's first turn takes.
    await waitFor(20, () => getJson(`${url}/v1/models`, { authorization: `Bearer ${handToken}` }));
  } finally {
    // The group, not the runner: see above. A signal to a group that has already gone is not an error.
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      // Nothing to stop.
    }
  }
};

// Mission control used to be a unit in the operator's own manager, and a user unit holds its port
// exactly as firmly as a system one: the new system unit cannot bind 4314 until this is gone. The
// deploy retires it after the build, so mission control serves for the length of the build, and it
// keeps the file until the new unit has answered, so a deploy that fails puts it back.
const OPERATOR_RUN_VIEW_UNIT = '/home/ubuntu/.config/systemd/user/card-machine-run-view.service';
const OPERATOR_RUNTIME = '/run/user/1000';

const operatorRunView = (verb: string): void => {
  execFileSync(RUNUSER, ['-u', 'ubuntu', '--', 'env', `XDG_RUNTIME_DIR=${OPERATOR_RUNTIME}`, 'systemctl', '--user', verb, 'card-machine-run-view.service'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
};

// Stops the operator's copy so the port is free, but leaves the file: if the deploy does not get the
// new unit answering, this puts mission control back exactly as it was.
const retireOperatorRunView = (): boolean => {
  if (!existsSync(OPERATOR_RUN_VIEW_UNIT)) return false;
  operatorRunView('disable');
  operatorRunView('stop');
  return true;
};

const restoreOperatorRunView = (): void => {
  operatorRunView('enable');
  operatorRunView('start');
};

export interface DeployResult {
  sha: string;
  release: string;
  buildId: string;
  proxyMainPid: number;
  viewMainPid: number;
  proxyRevision: string;
  servedBuildId: string;
  /** The public halves of the sealed secrets, in a form a person can seal to. Never a private key. */
  sealedSecrets: { publishedKey: string; fingerprint: string; taken: string[]; refused: { envelope: string; reason: string }[] };
  /**
   * Which Executor instances are serving out of this release, and what the others still lack. Nothing
   * in the deploy depends on it: an instance that is not ready is one whose token nobody has sealed
   * yet, which is the state this box is in on the day the code lands.
   */
  executors: { ready: string[]; waiting: { instance: string; missing: string[] }[] };
  /**
   * Whether the one door cards have to the outside is open. Every request a card's agents make is supposed
   * to arrive here, where the allowlist refuses what nobody approved and the real key is swapped in. A
   * report that says it is not ready is a report that says no card can make an approved call yet, which is
   * the expected state until the token this proxy reads with has been sealed.
   */
  ironProxy: { ready: boolean; missing: string[] };
  /** Whether a person can reach root with Todd's password, and anything else ubuntu can run as root. */
  breakGlass: BreakGlassReport;
  // What the deploy set up on the box this time; empty when it already had everything.
  prerequisites: string[];
  /**
   * What fills the disk, in numbers and a status only, never a path: this result is printed to the
   * public deploy log, and the paths are in the report file (root:ubuntu 0640) and the journal. 'ok'
   * means the report was written and every probe of the sandbox was refused; 'unconfined' means one
   * got through; 'failed' means the unit or the measuring failed; 'stale' means the report on disk is
   * older than this deploy.
   */
  diskReport: DiskReportSummary;
}

export const DISK_REPORT_DIRECTORY = join(RELEASES, 'disk-report');
export const DISK_REPORT_FILE = join(DISK_REPORT_DIRECTORY, 'report.json');
const DISK_REPORT_SCRIPT = join('scripts', 'server', 'disk-report.ts');
// Longer than the start script's own deadline of (RUNTIME_SECONDS + 60) s, which is itself longer than
// the unit's RuntimeMaxSec, so systemd ends the unit first and the start script second.
const DISK_REPORT_DEADLINE_MS = 1_000_000;

export interface DiskReportSummary {
  status: 'ok' | 'unconfined' | 'failed' | 'stale';
  measuredAt: string;
  usedBytes: number;
  countedBytes: number;
  openDeletedBytes: number;
  gapBytes: number;
  refused: number;
  attempts: number;
}

const DISK_STATUSES = new Set(['ok', 'unconfined', 'failed']);

/** The summary of a report as read from disk. Pure, and it cannot throw whatever the file holds. */
export const diskReportOf = (report: unknown, deployStartedAt: Date, ran: boolean): DiskReportSummary => {
  const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
  const number = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  const fields = record(report);
  const attempts = Array.isArray(fields.attempts) ? (fields.attempts as unknown[]) : [];
  // Only a time reaches the deploy's output, which is public: anything else in this field becomes ''.
  const claimed = typeof fields.measuredAt === 'string' ? fields.measuredAt : '';
  const measuredAt = claimed.length <= 40 && !Number.isNaN(Date.parse(claimed)) ? claimed : '';
  const measured = Date.parse(measuredAt);
  const reported = typeof fields.status === 'string' && DISK_STATUSES.has(fields.status) ? (fields.status as DiskReportSummary['status']) : 'failed';
  const status: DiskReportSummary['status'] = !ran || Number.isNaN(measured) ? 'failed' : measured < deployStartedAt.getTime() ? 'stale' : reported;
  return {
    status,
    measuredAt,
    usedBytes: number(record(fields.filesystem).usedBytes),
    countedBytes: number(fields.countedBytes),
    openDeletedBytes: number(record(fields.openDeleted).bytes),
    gapBytes: number(fields.gapBytes),
    refused: attempts.filter(entry => record(entry).refused === true).length,
    attempts: attempts.length,
  };
};

// Run after the prune, and it cannot throw: a deploy that published is a success whatever the disk
// report does. The release's own disk-report.ts starts the confined unit and waits for it; it is run
// as a child, never imported, and nothing it says reaches the deploy's output, which is public.
const measureDisk = (release: string, startedAt: Date): DiskReportSummary => {
  let ran = false;
  try {
    mkdirSync(DISK_REPORT_DIRECTORY, { recursive: true, mode: 0o750 });
    run('chown', ['root:ubuntu', DISK_REPORT_DIRECTORY]);
    chmodSync(DISK_REPORT_DIRECTORY, 0o750);
    execFileSync(process.execPath, [join(release, DISK_REPORT_SCRIPT), '--start'], { stdio: 'ignore', timeout: DISK_REPORT_DEADLINE_MS });
    ran = true;
  } catch {
    // The status below says 'failed'; the reason is in the journal, where a path may be.
  }
  return diskReportOf(readDiskReport(DISK_REPORT_FILE), startedAt, ran);
};

/**
 * The parsed report, or null. Only a regular file is read: a FIFO or a device in its place would block
 * the deploy or feed it without end. No report, or not one that parses, makes the summary 'failed'.
 */
export const readDiskReport = (path: string): unknown => {
  try {
    if (!lstatSync(path).isFile()) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};

// Sealed envelopes are opened here because this is already root, already gated by origin/main, and
// already the only thing a merge can change. Four properties matter and each is deliberate:
//
//   * It cannot fail the deploy. A handoff that is wrong is a handoff nobody has made yet, and a
//     deploy that refuses over it would take mission control down for a token no service needs yet.
//     The outcome is in the result instead, which is what the deploy log shows.
//   * It is the only way a root-only file appears without a person at a console. Adding a sudo verb
//     for it would widen the privileged surface for something that happens once per rotation.
//   * The published key is in the same result, so the person who seals does not have to run anything
//     on the box to learn where to send the envelope.
//   * It says nothing on stdout. The deploy job tees stdout into the report it parses as JSON, so one
//     line here would turn a published deploy into a failed step. What it took and what it left is
//     the result below, which the job reads; a hard failure alone says anything, and says it on
//     stderr, which the job does not pipe.
export const handOverSealedSecrets = async (options: { directory?: string; sealed?: string; publicFile?: string } = {}): Promise<DeployResult['sealedSecrets']> => {
  const { PUBLIC_STATE_FILE, SEALED_DIRECTORY, fingerprint, hostKeys, publicState, publishableKey, takeIn, writePublicState } = await import('./secret-zero.ts');
  const sealed = options.sealed ?? SEALED_DIRECTORY;
  try {
    // Anything may create a file here and nobody may list or replace another's, so the drop directory
    // can be written by the user mission control runs as and read only by root.
    mkdirSync(sealed, { recursive: true, mode: 0o733 });
    chmodSync(sealed, 0o1733);
    const keys = hostKeys(options.directory);
    const taken = takeIn({ keys, directory: sealed });
    const refused = [...taken.refused];
    try {
      writePublicState(options.publicFile ?? PUBLIC_STATE_FILE, publicState(keys));
    } catch (error) {
      refused.push({ envelope: '', reason: `could not publish the key for the sealing page: ${(error as Error).message}` });
    }
    return {
      publishedKey: publishableKey(keys),
      fingerprint: fingerprint(keys.publicKey),
      taken: taken.taken.map(entry => `${entry.slot} -> ${entry.path}`),
      refused,
    };
  } catch (error) {
    // Said once, on stderr, and the deploy continues.
    const reason = (error as Error).message;
    console.error(`could not take in sealed secrets: ${reason}`);
    return { publishedKey: '', fingerprint: '', taken: [], refused: [{ envelope: '', reason }] };
  }
};

// Mission control is a Next.js app, and the build id it serves is in the RSC payload of /control.
const servedBuildId = async (): Promise<string> => {
  const response = await fetch('http://127.0.0.1:4314/control', {
    headers: { RSC: '1', 'cache-control': 'no-cache' },
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error(`mission control answered ${String(response.status)}`);
  const record = (await response.text()).split('\n').find(line => line.startsWith('0:{'));
  if (!record) throw new Error('mission control served no build record');
  const parsed = JSON.parse(record.slice(2)) as { b?: string };
  if (!parsed.b) throw new Error('mission control served no build id');
  return parsed.b;
};

// What cards in containers need from the box. The deploy installs it because the deploy is the only
// path to root, and every step is skipped once it already holds. uidmap and slirp4netns let the
// operator run a rootless Docker of its own, which can reach nothing the operator cannot already
// reach; card-launcher is the one user that holds the box's Docker, and no agent runs as it.
export const HOST_PACKAGES = ['uidmap', 'slirp4netns'];
export const LAUNCHER_USER = 'card-launcher';

export interface HostFacts {
  installed: (name: string) => boolean;
  userExists: (user: string) => boolean;
  groups: (user: string) => string[];
}

export const prerequisiteSteps = (facts: HostFacts): Array<[string, string[]]> => {
  const steps: Array<[string, string[]]> = [];
  const missing = HOST_PACKAGES.filter(name => !facts.installed(name));
  if (missing.length > 0) steps.push(['apt-get', ['install', '-y', ...missing]]);
  const exists = facts.userExists(LAUNCHER_USER);
  if (!exists) {
    steps.push(['useradd', ['--system', '--create-home', '--shell', '/usr/sbin/nologin', '--comment', 'card machine launcher, the one user with docker', LAUNCHER_USER]]);
  }
  if (!exists || !facts.groups(LAUNCHER_USER).includes('docker')) steps.push(['usermod', ['-aG', 'docker', LAUNCHER_USER]]);
  return steps;
};

const answers = (command: string, args: string[]): string | null => {
  try {
    return run(command, args);
  } catch {
    return null;
  }
};

const liveHostFacts: HostFacts = {
  installed: name => answers('dpkg-query', ['-W', '-f', '${Status}', name]) === 'install ok installed',
  userExists: user => answers('id', ['-u', user]) !== null,
  groups: user => (answers('id', ['-nG', user]) ?? '').split(' '),
};

const describeStep = ([command, args]: [string, string[]]): string => [command, ...args].join(' ');

// Prints what it did through the deploy's report, and asks the box again afterwards: a step that
// ran but did not take is a refusal, not a success.
const ensurePrerequisites = (): string[] => {
  const taken = prerequisiteSteps(liveHostFacts).map(step => {
    run(step[0], step[1], { env: { DEBIAN_FRONTEND: 'noninteractive' } });
    return describeStep(step);
  });
  const left = prerequisiteSteps(liveHostFacts);
  if (left.length > 0) refuse(`the box still lacks what cards need after the deploy set it up: ${left.map(describeStep).join('; ')}`);
  return taken;
};

export const SWAP_FILES = { swaps: '/proc/swaps', meminfo: '/proc/meminfo', fstab: '/etc/fstab', fstabBefore: '/etc/fstab.before-no-swap' };
export type SwapFiles = typeof SWAP_FILES;
export const RELEASE_BUILD_RESERVE_KIB = 512 * 1024;
export const SWAP_DISABLED_MARK = '# swap disabled by card-machine-host (JUL-314): ';

const fieldsOf = (line: string): string[] => line.split(' ').join('\t').split('\t').filter(field => field.length > 0);

const kibOf = (field: string | undefined, what: string): number => {
  const kib = field !== undefined && field.length > 0 && field.split('').every(character => '0123456789'.includes(character)) ? Number(field) : NaN;
  if (!Number.isSafeInteger(kib)) refuse(`${what} reads "${field ?? ''}", not a number of KiB; nothing was changed`);
  return kib;
};

// /proc/swaps is a header, then `name type size used priority`.
export const swapsInUseKiB = (procSwaps: string): number[] =>
  procSwaps
    .split('\n')
    .slice(1)
    .filter(line => line.trim().length > 0)
    .map(line => kibOf(fieldsOf(line)[3], `/proc/swaps used for "${line.trim()}"`));

export const memAvailableKiB = (meminfo: string): number => {
  const fields = meminfo.split('\n').map(fieldsOf).find(line => line[0] === 'MemAvailable:');
  if (fields?.[2] !== 'kB') refuse('/proc/meminfo has no MemAvailable in kB, so the box cannot tell whether memory can take swap back; nothing was changed');
  return kibOf(fields?.[1], '/proc/meminfo MemAvailable');
};

const isSwapLine = (line: string): boolean => {
  const fields = fieldsOf(line);
  return fields.length >= 3 && !fields[0]!.startsWith('#') && fields[2] === 'swap';
};

export const fstabWithoutSwap = (fstab: string): string =>
  fstab
    .split('\n')
    .map(line => (isSwapLine(line) ? `${SWAP_DISABLED_MARK}${line}` : line))
    .join('\n');

export interface SwapPlan {
  swapoff: boolean;
  fstab: string | null;
}

export const planNoSwap = (files: SwapFiles): SwapPlan => {
  const inUse = swapsInUseKiB(readFileSync(files.swaps, 'utf8'));
  const fstab = readFileSync(files.fstab, 'utf8');
  if (inUse.length > 0) {
    const used = inUse.reduce((total, kib) => total + kib, 0);
    const available = memAvailableKiB(readFileSync(files.meminfo, 'utf8'));
    if (available < used + RELEASE_BUILD_RESERVE_KIB) {
      refuse(`swap holds ${String(used)} KiB and only ${String(available)} KiB of memory is available, less than that plus ${String(RELEASE_BUILD_RESERVE_KIB)} KiB, so turning swap off could end a process; nothing was changed. Free memory and deploy again.`);
    }
  }
  return { swapoff: inUse.length > 0, fstab: fstab.split('\n').some(isSwapLine) ? fstabWithoutSwap(fstab) : null };
};

const hasSwap = (plan: SwapPlan): boolean => plan.swapoff || plan.fstab !== null;

export const ensureNoSwap = (files: SwapFiles = SWAP_FILES, swapoff = (): void => void run('/usr/sbin/swapoff', ['-a'])): string[] => {
  const plan = planNoSwap(files);
  const taken: string[] = [];
  if (plan.swapoff) {
    swapoff();
    taken.push('swapoff -a');
  }
  if (plan.fstab !== null) {
    try {
      writeFileSync(files.fstabBefore, readFileSync(files.fstab), { flag: 'wx', mode: 0o644 });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
    writeFileSync(`${files.fstab}.new`, plan.fstab, { mode: 0o644 });
    renameSync(`${files.fstab}.new`, files.fstab);
    taken.push(`commented every swap line in ${files.fstab}`);
  }
  if (hasSwap(planNoSwap(files))) refuse('the box still has swap after the deploy turned it off');
  return taken;
};

export const deploy = async (): Promise<DeployResult> => {
  const startedAt = new Date();
  const prerequisites = [...ensureNoSwap(), ...ensurePrerequisites()];
  const sha = fetchMainTip();
  const release = releaseDirectory(sha);
  const buildIdFile = join(release, 'dashboard', '.next', 'BUILD_ID');
  const fresh = !existsSync(buildIdFile);

  if (fresh) {
    rmSync(release, { recursive: true, force: true });
    exportTree(sha, release);
    // The build writes here, so for the length of the build the tree belongs to the service user.
    run('chown', ['-R', `${VIEW_USER}:${VIEW_USER}`, release]);
    try {
      run('pnpm', ['install', '--frozen-lockfile', '--prod=false'], {
        user: VIEW_USER,
        cwd: release,
        env: { HOME: VIEW_HOME, PNPM_HOME: join(VIEW_HOME, '.local', 'share', 'pnpm') },
      });
      run('pnpm', ['install', '--frozen-lockfile', '--prod=false'], {
        user: VIEW_USER,
        cwd: join(release, 'dashboard'),
        env: { HOME: VIEW_HOME, PNPM_HOME: join(VIEW_HOME, '.local', 'share', 'pnpm') },
      });
      run('pnpm', ['run', 'build'], {
        user: VIEW_USER,
        cwd: join(release, 'dashboard'),
        env: { HOME: VIEW_HOME, PNPM_HOME: join(VIEW_HOME, '.local', 'share', 'pnpm'), NODE_ENV: 'production' },
      });
    } catch (error) {
      // A release that did not build is not what a service should run, and leaving it would make the
      // next deploy skip the build because BUILD_ID was absent and nothing else checks.
      rmSync(release, { recursive: true, force: true });
      throw error;
    }
    if (!existsSync(buildIdFile)) refuse(`the build at ${sha} produced no BUILD_ID`);
    // Locked to root: from here the service user runs this code and cannot change it. The one
    // exception is Next's runtime cache, which it writes while serving.
    run('chown', ['-R', 'root:root', release]);
    run('chmod', ['-R', 'go-w', release]);
    const cache = join(release, 'dashboard', '.next', 'cache');
    mkdirSync(cache, { recursive: true });
    run('chown', ['-R', `${VIEW_USER}:${VIEW_USER}`, cache]);
  }

  // The loader will run this file on the next deploy, so this is the last moment it can be shown to
  // start. Asked before the symlink moves: a release that cannot answer is not published.
  assertPayloadAnswers(release);

  // The proxy is smoke-tested from the release before the live one is replaced: this process is
  // reachable only through 4477, so a release that cannot answer would end the deploy session too.
  await smokeReleaseProxy(release, sha);

  // What the box served before this deploy, so a switch that does not work can be undone.
  const previousRelease = existsSync(CURRENT) ? readlinkSync(CURRENT) : null;

  // The symlink is swapped in one move, so a reader never sees a half-made release.
  const next = `${CURRENT}.new`;
  rmSync(next, { force: true });
  symlinkSync(release, next);
  renameSync(next, CURRENT);

  // And the release the loader falls back to when the payload in `current` will not start. Written
  // after the switch and before any unit restarts, so a loader that runs during this deploy already
  // has somewhere to go back to. The prune below keeps this release for the same reason.
  const fallback = join(RELEASES, 'previous');
  const fallbackNext = `${fallback}.new`;
  rmSync(fallbackNext, { force: true });
  if (previousRelease) {
    symlinkSync(previousRelease, fallbackNext);
    renameSync(fallbackNext, fallback);
  } else {
    rmSync(fallback, { force: true });
  }

  for (const unit of LIVE_UNITS) installUnit(sha, unit);
  run('systemctl', ['daemon-reload']);
  // Mission control's port is held by the operator's copy until this runs, so it is retired here,
  // after the build and before the switch. If the switch does not work, the copy is put back.
  const retiredOperator = retireOperatorRunView();

  const rollBack = (): void => {
    if (previousRelease) {
      const temporary = `${CURRENT}.rollback`;
      rmSync(temporary, { force: true });
      symlinkSync(previousRelease, temporary);
      renameSync(temporary, CURRENT);
    }
    if (retiredOperator) restoreOperatorRunView();
  };

  try {
    for (const unit of LIVE_UNITS) {
      run('systemctl', ['enable', unit]);
      run('systemctl', ['restart', unit]);
    }

    const buildId = readFileSync(buildIdFile, 'utf8').trim();
    const result: DeployResult = {
      sha,
      release,
      buildId,
      proxyMainPid: Number(unitValue(PROXY_UNIT, 'MainPID')),
      viewMainPid: Number(unitValue(VIEW_UNIT, 'MainPID')),
      proxyRevision: String(((await waitFor(20, () => getJson('http://127.0.0.1:4477/revision'))) as { revision?: string }).revision ?? ''),
      servedBuildId: await waitFor(20, servedBuildId),
      sealedSecrets: await handOverSealedSecrets(),
      executors: { ready: [], waiting: [] },
      ironProxy: { ready: false, missing: [] },
      breakGlass: { sudoers: { status: 'failed', reason: 'not reached' }, password: { status: 'waiting', reason: 'not reached' }, findings: [] },
      prerequisites,
      diskReport: diskReportOf(null, startedAt, false),
    };
    if (result.proxyRevision !== sha) refuse(`the proxy answers as ${result.proxyRevision}, published ${sha}`);
    if (result.servedBuildId !== buildId) refuse(`mission control serves build ${result.servedBuildId}, built ${buildId}`);
    if (!(result.proxyMainPid > 0) || !(result.viewMainPid > 0)) refuse('a restarted unit has no main process');
    // Only a release that has answered is one an Executor may be pointed at. Started before the checks
    // above, an instance would be serving a release the deploy is about to roll back.
    result.executors = (await import('./executors.ts')).provisionExecutors();
    // The door itself. Like the Executors it is best effort: a proxy with no sealed token is installed and
    // left stopped, and the report says which of the four things it is waiting for. It writes nothing to
    // stdout, because what it returns is what the deploy prints.
    result.ironProxy = (await import('./iron-proxy.ts')).provisionIronProxy();
    // The deploy is the only path to root, so it is what installs the person's way in. Best effort and
    // silent on stdout like the two above; what it did and what it found are in the report.
    result.breakGlass = (await import('./break-glass.ts')).provisionBreakGlass({ sudoCommands: HOST_SUDO_COMMANDS, runuser: RUNUSER });
    // The new unit is answering, so the operator's copy is no longer a fallback and its file goes:
    // nothing may be left that anything running as ubuntu could start.
    if (retiredOperator) run('rm', ['-f', OPERATOR_RUN_VIEW_UNIT]);
    // There is no self install here any more. The installed file is the loader, and the restart above
    // started it from this release; scripts/server/install-tool.ts, run as root by the unit's one
    // privileged line, is what puts the loader's own copy in place if it is ever missing or stale.
    // Only now, with both units answering from this release, is anything else safe to delete. The
    // release just switched away from stays: it is what a failed deploy returns to, and what the
    // loader falls back to if the payload here will not start.
    try {
      pruneReleases([sha, previousRelease ?? ''], readdirSync(join(RELEASES, 'releases')));
    } catch (error) {
      // A deploy that published is a success even if it could not tidy up an old directory.
      console.error(`could not remove an old release: ${(error as Error).message}`);
    }
    result.diskReport = measureDisk(release, startedAt);
    return result;
  } catch (error) {
    rollBack();
    throw error;
  }
};

const restart = (unit: string): void => {
  if (!isLiveUnit(unit)) refuse(`not a unit this file restarts: ${unit}`);
  run('systemctl', ['restart', unit]);
};

const status = (unit: string): string => {
  if (!isLiveUnit(unit)) refuse(`not a unit this file reads: ${unit}`);
  return ['ActiveState', 'SubState', 'MainPID', 'NRestarts', 'FragmentPath']
    .map(property => `${property}=${unitValue(unit, property)}`)
    .join(' ');
};

export const main = async (argv: string[]): Promise<number> => {
  try {
    const [verb, argument] = argv;
    // The loader asks this of a payload before it runs one, and the install step asks it of a loader
    // before moving it into place: it proves the file parses, resolves its imports and reaches its
    // top level, without touching a unit or a release.
    if (verb === HANDSHAKE) {
      if (argv.length !== 1) refuse(`${HANDSHAKE} takes no argument`);
      console.log('ok');
      return 0;
    }
    // Each verb takes what it takes and not one word more: a stray argument used to reach the deploy
    // below, because three names were destructured and `deploy x` leaves the third undefined.
    const takes = verb === 'restart' || verb === 'status' ? 1 : 0;
    if (verb !== 'deploy' && verb !== 'verify' && takes === 0) refuse(USAGE);
    if (argv.length !== takes + 1) refuse(`${verb} takes ${takes === 1 ? 'a unit' : 'no argument'}, and nothing else`);
    if (verb === 'deploy') {
      console.log(JSON.stringify(await deploy(), null, 2));
      return 0;
    }
    if (verb === 'verify') {
      // What is installed is what the current release contains, and it is root's file.
      const sha = run('git', ['--git-dir', MIRROR, 'rev-parse', 'refs/remotes/origin/main']);
      for (const unit of LIVE_UNITS) {
        const installed = readFileSync(join(SYSTEMD, unit), 'utf8');
        if (installed !== readFileSync(unitFileOf(sha, unit), 'utf8')) refuse(`${unit} on the box differs from ${sha}`);
      }
      // The installed tool is a loader, so what matters is that it is this release's loader and that
      // it can find a payload to run. Before this change the installed file was a copy of this one,
      // and it was the one thing no merge could replace: the release prune was merged, deployed, and
      // did not run, because the installed tool predated it. A box running a tool main does not have
      // is a box that cannot carry a fix, so this says so.
      const merged = run('git', ['--git-dir', MIRROR, 'show', `${sha}:${LOADER_SOURCE}`]);
      if (!existsSync(SELF_PATH) || readFileSync(SELF_PATH, 'utf8').trim() !== merged.trim()) {
        refuse(`${SELF_PATH} on the box is not ${sha}'s loader: a deploy runs the installed file, so main cannot reach it`);
      }
      // The loader falls back to the release behind `current`, and that release is the box's only way
      // back when a payload will not start. A fallback that names nothing, or a release the prune has
      // since removed, is a repair path that only looks present, so it is checked here. A box holding
      // a single release has nothing to fall back to yet and that is not a fault.
      const releases = readdirSync(join(RELEASES, 'releases'));
      if (releases.length > 1) {
        const fallback = join(RELEASES, 'previous');
        if (!existsSync(fallback)) refuse(`${fallback} is missing, so a payload that will not start leaves no way back`);
        const target = realpathSync(fallback);
        if (!existsSync(join(target, LOADER_PAYLOAD))) refuse(`${fallback} names ${target}, which has no deploy tool to run`);
      }
      if (hasSwap(planNoSwap(SWAP_FILES))) refuse('the box has swap, or a swap line in /etc/fstab, so memory can reach a disk; a deploy turns it off');
      // Asked through the installed file and the shim, so this covers the loader, the symlink and the
      // payload it chooses, in the shape the deploy job runs it.
      const answer = run(HOST_TOOL, [HANDSHAKE]);
      if (answer !== 'ok') refuse(`${HOST_TOOL} ${HANDSHAKE} answered "${answer}"`);
      console.log(`both units on the box match ${sha} and the deploy tool runs it`);
      return 0;
    }
    if (verb === 'restart') {
      if (!argument) refuse('restart takes a unit');
      restart(argument);
      console.log(`${argument}: ${status(argument)}`);
      return 0;
    }
    if (verb === 'status') {
      if (!argument) refuse('status takes a unit');
      console.log(status(argument));
      return 0;
    }
    return refuse(USAGE);
  } catch (error) {
    if (error instanceof Refusal) {
      console.error(`card-machine-host: ${error.message}`);
      return error.status;
    }
    throw error;
  }
};

// argv[1] is whatever path the caller typed and import.meta.filename carries symlinks resolved, so
// the two are only equal when the caller names the real file. A deploy reached through a symlinked
// path would otherwise do nothing and exit 0, which is indistinguishable from a deploy that worked.
const entry = process.argv[1] === undefined || !existsSync(process.argv[1]) ? '' : realpathSync(process.argv[1]);

if (entry === import.meta.filename) {
  process.exit(await main(process.argv.slice(2)));
}
