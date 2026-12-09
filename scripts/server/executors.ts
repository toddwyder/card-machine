// The Executor instances: three of them, one per Unix account, because a key belongs to an account
// and not to a role.
//
// Executor mints one bearer token per instance and has no per-caller identity, so "the machine may
// read this vault and the builder may not" cannot be a policy inside one instance. It has to be file
// ownership: the verifier's 1Password token exists in a directory only the verifier's account can
// read, and the tool that posts a verdict exists only in that account. That is why there are three
// instances and not one with three connections.
//
// Nothing here creates a secret. Each instance's 1Password service-account token arrives through the
// sealed-envelope handoff in scripts/server/secret-zero.ts, encrypted to the host key under
// /etc/credstore.encrypted, and this file only names the slot each account reads. Until a credential is
// there the unit is installed and left stopped, and the deploy report says which account is waiting for
// which token. A deploy that cannot bring an Executor up is not a failed deploy: mission control does
// not depend on any of this, and taking the box down over a service that is not serving yet would be
// the wrong trade.
//
// The one thing that does not fit in Executor is GitHub. There is no GitHub plugin and no RSA-SHA256
// primitive, so an App key cannot be used from inside the sandbox at all. The minter
// (scripts/server/github-minter.ts) is the door: loopback only, takes the PEM in the request, signs
// one JWT, returns one installation token and holds nothing.

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CREDSTORE, SLOTS, credentialPathOf } from './secret-zero.ts';
import { fileURLToPath } from 'node:url';

export const SYSTEMD = '/etc/systemd/system';
export const RELEASES = '/srv/card-machine';
export const CURRENT = join(RELEASES, 'current');
export const EXECUTOR_BINARY = '/usr/local/bin/executor';
// The version proven live on this box on 7 Dec: onepassword.configure resolved a field into an
// outbound header with no plaintext on disk. Anything else is a version nobody has watched work.
export const EXECUTOR_VERSION = '1.6.11';
export const EXECUTOR_STATE = '/var/lib/card-executor';
export const MINTER_UNIT = 'card-machine-github-minter.service';
export const MINTER_SOURCE = 'scripts/server/github-minter.ts';

// Each instance names one vault and one port. The vault is the whole of what that account may read:
// 1Password scopes a service account to a vault, so the boundary the runbook asks for is that scope
// and the file's owner together, and neither alone is enough.
export type ExecutorInstance = {
  name: string;
  user: string;
  port: number;
  vault: string;
  why: string;
};

export const EXECUTOR_INSTANCES: ExecutorInstance[] = [
  {
    name: 'machine',
    user: 'card-executor-machine',
    port: 4788,
    vault: 'Julia Agents',
    why: 'the agents reach the card machine through this one, and it also runs the GitHub minter',
  },
  {
    name: 'verifier',
    user: 'card-executor-verifier',
    port: 4789,
    vault: 'Julia Verifier',
    why: 'the checker posts the verdict, and no other account has a tool that can',
  },
  {
    name: 'build',
    user: 'card-executor-build',
    port: 4790,
    vault: 'Julia Build',
    why: 'the builder account gets Command Code, Sentry, Axiom and Linear, and nothing else',
  },
];

export const executorUnitName = (instance: ExecutorInstance): string => `card-machine-executor-${instance.name}.service`;

// The units are checked in under scripts/server/units and installed from the release, like the two
// live units: a unit file decides what runs as which user with which key, so it is not something this
// file may compose. checks/units.ts holds them to the restart, start-limit and kill-mode rules.
export const EXECUTOR_UNITS = [...EXECUTOR_INSTANCES.map(executorUnitName), MINTER_UNIT];

// The credential the handoff writes, and the only path this account's unit is given. The slot table is
// the single source of the name: an instance with no slot is a mistake to hear about at deploy time,
// not a file that quietly never gets written.
export const tokenSlotOf = (instance: ExecutorInstance): string => `executor-${instance.name}/op-sa-token`;

export const credentialFileOf = (instance: ExecutorInstance, credstore: string = CREDSTORE): string => {
  const slot = SLOTS[tokenSlotOf(instance)];
  if (!slot) throw new Error(`the ${instance.name} executor has no slot in scripts/server/secret-zero.ts`);
  return credentialPathOf(slot, credstore);
};

export const statePathOf = (instance: ExecutorInstance, state: string = EXECUTOR_STATE): string => join(state, instance.name);

const run = (command: string, args: string[]): string =>
  execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const succeeds = (command: string, args: string[]): boolean => {
  try {
    run(command, args);
    return true;
  } catch {
    return false;
  }
};

export const userExists = (user: string): boolean => succeeds('id', ['-u', user]);

// No shell and no home: nothing signs in as these accounts, and a login shell on an account that
// holds a vault token is a way in that does not need the token's owner.
export const createExecutorUsers = (instances: ExecutorInstance[] = EXECUTOR_INSTANCES): void => {
  for (const instance of instances) {
    if (userExists(instance.user)) continue;
    run('useradd', ['--no-create-home', '--shell', '/usr/sbin/nologin', '--comment', `card machine Executor ${instance.name}`, instance.user]);
  }
};

// The state directory is the instance's own data directory, owned by the account, because
// ProtectSystem=strict makes everything else read-only to it. The credstore is root's: the handoff
// encrypts into it as root, and the account decrypts through systemd, never by opening it.
export const createExecutorDirectories = (
  instances: ExecutorInstance[] = EXECUTOR_INSTANCES,
  { state = EXECUTOR_STATE, credstore = CREDSTORE }: { state?: string; credstore?: string } = {},
): void => {
  mkdirSync(state, { recursive: true, mode: 0o755 });
  if (!existsSync(credstore)) mkdirSync(credstore, { recursive: true, mode: 0o700 });
  for (const instance of instances) {
    const directory = statePathOf(instance, state);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    run('chown', ['-R', `${instance.user}:${instance.user}`, directory]);
  }
};

export const credentialIsInPlace = (instance: ExecutorInstance, credstore: string = CREDSTORE): boolean => {
  const credential = credentialFileOf(instance, credstore);
  if (!existsSync(credential)) return false;
  const stat = statSync(credential);
  return stat.isFile() && (stat.mode & 0o077) === 0;
};

export type ExecutorReadiness = {
  instance: string;
  user: string;
  ready: boolean;
  missing: string[];
};

// What an instance is still waiting for. This is why the file reports instead of throwing: on the day
// this lands no service-account token exists yet, and every instance is legitimately waiting for one.
export const readinessOf = (
  instance: ExecutorInstance,
  {
    binary = EXECUTOR_BINARY,
    credstore = CREDSTORE,
    hasUser = userExists,
  }: { binary?: string; credstore?: string; hasUser?: (user: string) => boolean } = {},
): ExecutorReadiness => {
  const missing: string[] = [];
  if (!hasUser(instance.user)) missing.push(`the ${instance.user} account`);
  if (!existsSync(binary)) missing.push(`the executor binary at ${binary}`);
  if (!credentialIsInPlace(instance, credstore)) missing.push(`a sealed token in ${credentialFileOf(instance, credstore)}`);
  return { instance: instance.name, user: instance.user, ready: missing.length === 0, missing };
};

// The unit comes from the release, like the deploy's own two: the file decides what runs as which
// account with which key, so it is not something a caller hands in. Written beside the target and
// renamed, so no reload ever reads a half-written unit.
export const installUnitFromRelease = (
  unit: string,
  { release = CURRENT, systemd = SYSTEMD }: { release?: string; systemd?: string } = {},
): boolean => {
  const source = join(release, 'scripts', 'server', 'units', unit);
  if (!existsSync(source)) throw new Error(`the release has no ${unit} at ${source}`);
  const text = readFileSync(source, 'utf8');
  if (!text.includes('[Service]')) throw new Error(`${unit} in the release has no [Service] section`);
  const target = join(systemd, unit);
  if (existsSync(target) && readFileSync(target, 'utf8') === text) return false;
  mkdirSync(systemd, { recursive: true });
  const temporary = `${target}.new`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, text, { mode: 0o644 });
  chmodSync(temporary, 0o644);
  renameSync(temporary, target);
  return true;
};

const isActive = (unit: string): boolean => succeeds('systemctl', ['is-active', '--quiet', unit]);

const isEnabled = (unit: string): boolean => succeeds('systemctl', ['is-enabled', '--quiet', unit]);

const enableAndRestart = (unit: string): void => {
  run('systemctl', ['enable', unit]);
  run('systemctl', ['restart', unit]);
};

const stopAndDisable = (unit: string): void => {
  if (isActive(unit)) run('systemctl', ['stop', unit]);
  if (isEnabled(unit)) run('systemctl', ['disable', unit]);
};

// npm's prefix for the Executor: the one directory a unit can rely on, and one root owns.
export const EXECUTOR_PREFIX = '/usr/local';

// Where the platform package puts the binary. It ships bin/executor and declares no "bin" field in
// its package.json, so npm links nothing into <prefix>/bin and the deploy has to make the link.
export const EXECUTOR_SHIPPED = join(EXECUTOR_PREFIX, 'lib', 'node_modules', 'executor', 'bin', 'executor');

export const linkExecutorBinary = (shipped = EXECUTOR_SHIPPED, target = EXECUTOR_BINARY): string[] => {
  if (!existsSync(shipped)) return [`npm installed executor but there is no ${shipped}`];
  try {
    mkdirSync(dirname(target), { recursive: true });
    // A link left by an interrupted deploy points at a version that is gone, so it is removed first:
    // existsSync followed it, so a dangling one reaches this line.
    rmSync(target, { force: true });
    symlinkSync(shipped, target);
  } catch (error) {
    return [`could not link ${shipped} to ${target}: ${((error as Error).message.split('\n')[0] ?? '')}`];
  }
  return [];
};

const installExecutorBinary = (): string[] => {
  if (existsSync(EXECUTOR_BINARY)) return [];
  try {
    // npm checks the tarball against the registry's integrity hash. The version is pinned, and the
    // binary is asked what it is afterwards: something that installs under this name and answers a
    // different version is not the build that was proven.
    // --prefix, because npm reads the caller's ~/.npmrc and the deploy runs with HOME=/home/ubuntu,
    // where that file sets prefix=/home/ubuntu/.local. Without it the install lands in a person's
    // home and the units, which run as card-executor-<name>, find nothing to execute.
    // No --ignore-scripts: the platform package uses its install step to put the binary in place, and
    // skipping it leaves a package directory with no executable in it.
    run('npm', ['install', '--global', '--prefix', EXECUTOR_PREFIX, `executor@${EXECUTOR_VERSION}-linux-x64`]);
  } catch (error) {
    return [`npm could not install executor@${EXECUTOR_VERSION}-linux-x64: ${((error as Error).message.split('\n')[0] ?? '')}`];
  }
  const linkProblems = linkExecutorBinary();
  if (linkProblems.length > 0) return linkProblems;
  try {
    const version = run(EXECUTOR_BINARY, ['--version']);
    if (!version.includes(EXECUTOR_VERSION)) return [`${EXECUTOR_BINARY} answers ${version}, not ${EXECUTOR_VERSION}`];
  } catch (error) {
    return [`could not ask ${EXECUTOR_BINARY} what version it is: ${((error as Error).message.split('\n')[0] ?? '')}`];
  }
  return [];
};

export type ExecutorReport = {
  ready: string[];
  waiting: { instance: string; missing: string[] }[];
};

// Called from the deploy, after the release is switched and the live units answer. Everything here is
// best effort on purpose: the report says what is serving and what is waiting, and a failure is a line
// on stderr, never a refused deploy. It says nothing on stdout for the same reason the handoff does not:
// the deploy job parses stdout as the report.
export const provisionExecutors = (
  {
    release = CURRENT,
    state = EXECUTOR_STATE,
    credstore = CREDSTORE,
    systemd = SYSTEMD,
    binary = EXECUTOR_BINARY,
    installBinary = true,
    instances = EXECUTOR_INSTANCES,
  }: {
    release?: string;
    state?: string;
    credstore?: string;
    systemd?: string;
    binary?: string;
    installBinary?: boolean;
    instances?: ExecutorInstance[];
  } = {},
): ExecutorReport => {
  const ready: string[] = [];
  const waiting: ExecutorReport['waiting'] = [];

  try {
    createExecutorUsers(instances);
    createExecutorDirectories(instances, { state, credstore });
  } catch (error) {
    console.error(`executors: could not create the accounts and directories: ${(error as Error).message}`);
    return { ready, waiting: instances.map(instance => ({ instance: instance.name, missing: ['an account and directory this deploy could not create'] })) };
  }

  if (installBinary) {
    for (const line of installExecutorBinary()) console.error(`executors: ${line}`);
  }

  let reloaded = false;
  for (const unit of [...instances.map(executorUnitName), MINTER_UNIT]) {
    try {
      if (installUnitFromRelease(unit, { release, systemd })) reloaded = true;
    } catch (error) {
      console.error(`executors: ${unit} is not in the release: ${(error as Error).message}`);
      waiting.push({ instance: unit, missing: [`${unit} is not in the release`] });
    }
  }
  if (reloaded) {
    try {
      run('systemctl', ['daemon-reload']);
    } catch (error) {
      console.error(`executors: systemctl could not reload: ${(error as Error).message}`);
    }
  }

  for (const instance of instances) {
    const readiness = readinessOf(instance, { binary, credstore });
    const unit = executorUnitName(instance);
    if (!readiness.ready) {
      waiting.push({ instance: readiness.instance, missing: readiness.missing });
      try {
        stopAndDisable(unit);
      } catch (error) {
        console.error(`executors: could not leave ${unit} stopped: ${(error as Error).message}`);
      }
      continue;
    }
    try {
      enableAndRestart(unit);
      ready.push(readiness.instance);
    } catch (error) {
      waiting.push({ instance: readiness.instance, missing: [`${unit} did not start: ${(error as Error).message.split('\n')[0] ?? ''}`] });
      console.error(`executors: ${unit} did not start: ${(error as Error).message}`);
    }
  }

  // The minter holds no key, so it is ready as soon as the release has its file. It is restarted on
  // every deploy that reaches here, because a running node keeps the copy of the file it loaded.
  if (!existsSync(join(release, MINTER_SOURCE))) {
    waiting.push({ instance: 'minter', missing: [`${join(release, MINTER_SOURCE)} is not in the release`] });
    try {
      stopAndDisable(MINTER_UNIT);
    } catch (error) {
      console.error(`executors: could not leave ${MINTER_UNIT} stopped: ${(error as Error).message}`);
    }
  } else {
    try {
      enableAndRestart(MINTER_UNIT);
      ready.push('minter');
    } catch (error) {
      waiting.push({ instance: 'minter', missing: [`${MINTER_UNIT} did not start: ${(error as Error).message.split('\n')[0] ?? ''}`] });
      console.error(`executors: ${MINTER_UNIT} did not start: ${(error as Error).message}`);
    }
  }

  return { ready, waiting };
};

const main = (argv: string[]): number => {
  // --check only reads, so anyone may ask what is ready. Installing does not exist as a verb: the
  // deploy is the only thing that runs it, and the deploy is already root and already gated by
  // origin/main. Asking for it as another user says so instead of failing on the first chown.
  if (argv.includes('--check')) {
    const waiting = EXECUTOR_INSTANCES.map(instance => readinessOf(instance)).filter(readiness => !readiness.ready);
    console.log(
      JSON.stringify(
        {
          ready: EXECUTOR_INSTANCES.map(instance => readinessOf(instance)).filter(readiness => readiness.ready).map(readiness => readiness.instance),
          waiting: waiting.map(readiness => ({ instance: readiness.instance, missing: readiness.missing })),
        },
        null,
        2,
      ),
    );
    return waiting.length === 0 ? 0 : 1;
  }
  if (process.getuid?.() !== 0) {
    console.error('executors installs units and accounts, which is the deploy as root; use --check to ask what is ready');
    return 77;
  }
  const report = provisionExecutors();
  console.log(JSON.stringify(report, null, 2));
  return report.waiting.length === 0 ? 0 : 1;
};

const isDirect = (): boolean => Boolean(process.argv[1]) && resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);

if (isDirect()) process.exitCode = main(process.argv.slice(2));
