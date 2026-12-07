// The deploy tool that is installed on the box: a fixed loader, and the only file root executes.
//
// It runs the deploy tool that the release in /srv/card-machine/current contains, so the privileged
// code is always the merged commit that is serving, and a merge to main reaches root on the next
// deploy instead of one deploy late.
//
// Why the installed file is a loader and not a copy. Until 7 Dec the installed file was a copy of the
// host tool the last deploy published, and it replaced itself. Once ubuntu's blanket sudo was gone,
// that copy could only be replaced by itself: the one sudoers rule names six argument lists and none
// of them writes a file. On 7 Dec the box ran a 19599 byte tool that predated the release prune, so
// the prune merged in #128 could never run, six releases of about three gigabytes each stayed on the
// disk, and the volume reached 90% with room for two more deploys. A file that has to replace itself
// with nothing else allowed to replace it is a one-way door, and the box walked through it.
//
// Two releases, so a payload that will not start is not the end. `/srv/card-machine/previous` names
// the release the last deploy switched away from. If the payload in `current` does not answer its
// handshake, this file runs the previous release's payload, which is a complete deploy tool that
// publishes whatever origin/main is now. That is the way back that does not need a person at a
// console: the box can still deploy, and the fix arrives the way every other change arrives.
//
// What this does not cover, recorded rather than hidden: a payload that answers its handshake and
// then fails inside `deploy` cannot be repaired without a console. The door is narrow (the file must
// parse, resolve its imports and reach its top level) and the deploy asks the same question of the
// release it is about to publish, so the failure has to be in code that only runs during a deploy.
// Nothing on this box can widen the door: the loader itself is only replaced by a root write, and
// the only root write any merge reaches is this file's own install step.

import { spawn, spawnSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

// The release tree, and the two names a deploy keeps current. Everything else is a name a deploy
// reads, and a name this file will not take from an argument.
export const RELEASES = '/srv/card-machine';
export const CURRENT = join(RELEASES, 'current');
export const PREVIOUS = join(RELEASES, 'previous');
export const RELEASES_DIRECTORY = join(RELEASES, 'releases');

// The payload inside a release, and the question this file asks before it runs one. A deploy tool
// that cannot answer is a deploy tool that cannot publish, and the whole point of the handshake is
// to find that out before root is running it.
export const PAYLOAD = join('scripts', 'server', 'host.ts');
export const HANDSHAKE = '--handshake';
export const HANDSHAKE_ANSWER = 'ok';

// How a file is asked its handshake, kept as a value so a test can answer for a release tree it is
// not root enough to build. Nothing but the default runs in production: node, the file, the flag.
export type Execute = (command: string, args: string[]) => { status: number | null; stdout?: string | null };

const runSync = (command: string, args: string[]): { status: number | null; stdout: string } =>
  spawnSync(command, args, { encoding: 'utf8', timeout: 20_000 });

export class Unusable extends Error {
  readonly status = 64;
}

/**
 * The payload inside `release`, if root owns it and nothing else may write it.
 *
 * The release is root-owned, so this is a second lock rather than the first: a payload that has been
 * replaced by anything but root is not run even if the symlink points at it. The resolved path is
 * what runs, so a symlink inside the release cannot move root's execution somewhere else.
 */
export const payloadPath = (
  release: string,
  real: (path: string) => string = realpathSync,
  stat: (path: string) => { uid: number; mode: number } = statSync,
  inside: string = `${RELEASES_DIRECTORY}/`,
): string | undefined => {
  let resolved: string;
  try {
    resolved = real(join(release, PAYLOAD));
  } catch {
    return undefined;
  }
  if (!resolved.startsWith(inside)) return undefined;
  let stats: { uid: number; mode: number };
  try {
    stats = stat(resolved);
  } catch {
    return undefined;
  }
  if (stats.uid !== 0) return undefined;
  if ((stats.mode & 0o022) !== 0) return undefined;
  return resolved;
};

/** True when `payload` starts under `node` and answers the handshake. */
export const answers = (payload: string, node: string = process.execPath, execute: Execute = runSync): boolean => {
  const result = execute(node, [payload, HANDSHAKE]);
  if (result.status !== 0) return false;
  return (result.stdout ?? '').trim() === HANDSHAKE_ANSWER;
};

export type Chosen = { payload: string; fellBack: boolean };

/**
 * The first of current, previous that is a root-owned payload and answers.
 *
 * Current first, because that is the commit main published. Previous only when current cannot start,
 * because a deploy tool one release behind still publishes main: which is the difference between a
 * box that can carry a fix and a box that needs a person.
 */
export const choosePayload = (
  node: string = process.execPath,
  execute: Execute = runSync,
  releases: string[] = [CURRENT, PREVIOUS],
  real: (path: string) => string = realpathSync,
  stat: (path: string) => { uid: number; mode: number } = statSync,
  inside: string = `${RELEASES_DIRECTORY}/`,
): Chosen => {
  const reasons: string[] = [];
  for (const [index, release] of releases.entries()) {
    const payload = payloadPath(release, real, stat, inside);
    if (!payload) {
      reasons.push(`${release}: no root-owned ${PAYLOAD}`);
      continue;
    }
    if (!answers(payload, node, execute)) {
      reasons.push(`${payload}: did not answer ${HANDSHAKE}`);
      continue;
    }
    return { payload, fellBack: index > 0 };
  }
  throw new Unusable(`no release this box can run the deploy tool from. ${reasons.join('; ')}`);
};

const main = (argv: string[]): number => {
  let chosen: Chosen;
  try {
    chosen = choosePayload();
  } catch (error) {
    if (error instanceof Unusable) {
      console.error(`card-machine-host: ${error.message}`);
      return error.status;
    }
    throw error;
  }
  // Root's own health question, asked by the install step before it moves a new loader into place:
  // it proves this file reached its top level and found a payload it can run.
  if (argv[0] === HANDSHAKE) {
    if (argv.length !== 1) {
      console.error(`card-machine-host: ${HANDSHAKE} takes no argument`);
      return 64;
    }
    console.log(HANDSHAKE_ANSWER);
    return 0;
  }
  if (chosen.fellBack) console.error(`card-machine-host: running the previous release's payload, ${chosen.payload}`);

  // Never through a buffer and never through a shell: a deploy prints a JSON report on stdout that
  // the workflow parses, so the child keeps this process's own streams.
  const child = spawn(process.execPath, [chosen.payload, ...argv], { stdio: 'inherit' });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(signal, () => {
      child.kill(signal);
    });
  }
  child.on('close', (code, signal) => {
    // A deploy killed by a signal is a deploy that failed that way, and the caller has to see it.
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
  return 0;
};

// Same guard as the other two entry points, and for the same reason: import.meta.filename carries
// symlinks resolved and argv[1] is whatever the caller typed, so a copy reached through a symlink
// would do nothing and exit 0. This file is the one root runs, so a silent no-op here is a deploy
// that reports success and changes nothing.
export const invokedAs = (argv: string[] = process.argv): string => {
  const entry = argv[1];
  if (entry === undefined) return '';
  try {
    return realpathSync(entry);
  } catch {
    return entry;
  }
};

if (invokedAs() === import.meta.filename) {
  process.exitCode = main(process.argv.slice(2));
}
