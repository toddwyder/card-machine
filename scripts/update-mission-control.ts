#!/usr/bin/env node
// Moves mission control's checkout onto main as GitHub has it, builds the dashboard it serves, and
// restarts the service on that build. A merge is therefore the whole deploy: nobody has to pull on
// the server or rebuild by hand, and the version Todd presses Start on is the version on main.
//
// It runs from the checkout it updates, which is why every path below is absolute and the git
// commands name the checkout explicitly. It is safe to run again at any time: a checkout already on
// main with a matching build record is left alone, and a phase that fails names itself and holds the
// next runs back until main moves, so a broken merge cannot be rebuilt on a five-minute loop.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const DEFAULT_CHECKOUT = '/home/ubuntu/card-machine';
export const DEFAULT_REF = 'origin/main';
export const DEFAULT_UNIT = 'card-machine-run-view.service';
export const DEFAULT_URL = 'http://127.0.0.1:4314/control';

// Installed git hooks rebuild the knowledge graph after every commit, so these files are routinely
// dirty in the checkout and are never worth holding an update back for. Anything else dirty is
// someone's work in progress and the update stops rather than discard it.
export const REGENERATED = ['graphify-out/'];

// Where the checkout records which commit the build it serves was made from, so a later run can
// tell a rebuild it still owes from one it already did.
export const RECORD = '.artifacts/mission-control-build.json';
// Work a run still owes: which lockfile each tree's dependencies were installed from, and the merge a
// build failed on. Kept apart from RECORD, which only ever names a build that is actually serving.
export const WORK = '.artifacts/mission-control-work.json';
const LOCK = '.artifacts/mission-control-update.lock';
const RUN_RECORD = '.artifacts/run-view/run.json';
const LOCK_STALE_MS = 30 * 60 * 1000;
const HEALTH_MS = 30_000;

// A run record only stops an update while the card it names is actually up.
const TERMINAL = new Set(['finished', 'stopped']);

export type Runner = (command: string, args: string[], cwd: string) => Promise<string>;

export type Facts = {
  /** Status in the run record, or null when there is no run record to read. */
  run: string | null;
  /** The commit the checkout is on, or null when it cannot be read. */
  head: string | null;
  /** The commit `origin/main` names, or null when there is no ref to name. */
  target: string | null;
  /** The commit the build record says the served build was made from. */
  built: string | null;
  /** Tracked paths changed in the checkout. */
  dirty: string[];
  /** The merge a build, restart or health check already failed on, and the phase that failed. */
  failed?: { commit: string; phase: string } | null;
};

export type Plan =
  | { action: 'skip'; code: string; reason?: string }
  | { action: 'up-to-date'; commit: string }
  | { action: 'update'; target: string; move: boolean };

export type UpdateResult =
  | { action: 'skip'; code: string; reason?: string }
  | { action: 'up-to-date'; commit: string }
  | { action: 'updated'; commit: string; previous: string | null; moved: boolean }
  | { action: 'failed'; phase: string; reason: string };

/** The reasons to stop before touching the network, so a live card or someone's work is left alone. */
export function stopEarly(facts: { run: string | null; dirty: string[] }): Extract<Plan, { action: 'skip' }> | null {
  const { run, dirty } = facts;
  if (run && !TERMINAL.has(run)) return { action: 'skip', code: 'active-run', reason: run };
  // An unreadable record could be a live card, so it stops the update like one.
  const blocking = dirty.filter(path => !REGENERATED.some(prefix => path.startsWith(prefix)));
  if (blocking.length) return { action: 'skip', code: 'dirty-checkout', reason: blocking.join(', ') };
  return null;
}

export function decideUpdate(facts: Facts): Plan {
  const { head, target, built } = facts;
  const early = stopEarly(facts);
  if (early) return early;
  if (!target) return { action: 'skip', code: 'no-target' };
  if (head === target && built === target) return { action: 'up-to-date', commit: target };
  // A merge that failed to build is not retried, because the failure is in the code and every retry
  // would overwrite the page the Run view serves. Main moving on clears it.
  if (facts.failed && facts.failed.commit === target) {
    return { action: 'skip', code: 'build-failed', reason: `failed at ${facts.failed.phase}` };
  }
  return { action: 'update', target, move: head !== target };
}

// The same rule Start and the Run view use to call a card live (dashboard/lib/card-session.ts
// isLive): no end time and a heartbeat inside the last 30 seconds. A record whose beat stopped
// belongs to a process that is gone, so a card killed or lost to a reboot cannot hold the server
// on an old build for good.
const LIVE_WITHIN_MS = 30_000;

/** The status of a card that is really up, or null when nothing is running. An unreadable record counts as live. */
export function runStatus(file: string, now: number = Date.now()): string | null {
  if (!existsSync(file)) return null;
  let record: { status?: unknown; endedAt?: unknown; heartbeatAt?: unknown };
  try {
    record = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return 'unreadable';
  }
  if (record.endedAt) return null;
  if (!(now - Number(record.heartbeatAt ?? 0) < LIVE_WITHIN_MS)) return null;
  return typeof record.status === 'string' ? record.status : 'unreadable';
}

export function buildCommit(checkout: string): string | null {
  const file = join(checkout, RECORD);
  if (!existsSync(file)) return null;
  try {
    const record = JSON.parse(readFileSync(file, 'utf8')) as { commit?: unknown };
    return typeof record.commit === 'string' ? record.commit : null;
  } catch {
    return null;
  }
}

export type Work = { installed: Record<string, string>; failed: { commit: string; phase: string } | null };

/** What the last runs installed and where they failed, so a retry skips work it already did. */
export function workState(checkout: string): Work {
  try {
    const work = JSON.parse(readFileSync(join(checkout, WORK), 'utf8')) as Partial<Work>;
    const installed = work.installed && typeof work.installed === 'object' ? work.installed : {};
    const failed = work.failed && typeof work.failed === 'object' ? (work.failed as Work['failed']) : null;
    return { installed: installed as Record<string, string>, failed: failed ?? null };
  } catch {
    return { installed: {}, failed: null };
  }
}

/** A fingerprint of a lockfile, so a tree installed from a different one is a tree that needs installing. */
function lockHash(file: string): string {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch {
    return 'missing';
  }
}

export type Options = {
  checkout?: string;
  ref?: string;
  unit?: string;
  url?: string;
  git?: Runner;
  run?: Runner;
  reach?: (url: string) => Promise<boolean>;
  log?: (line: string) => void;
  now?: () => number;
  /** How long the restarted service has to answer before the update is called failed. */
  healthMs?: number;
};

const spawn: Runner = async (command, args, cwd) => {
  const { stdout } = await exec(command, args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return stdout;
};

export const reachable = async (url: string): Promise<boolean> => {
  try {
    // A server that accepts the connection and then goes quiet would hang this run until systemd's
    // timeout, so one request waits no longer than a few seconds.
    const answer = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    // A route that is gone answers 404 while the server is up, so only a real answer counts.
    // A redirect or an error page means something answered but not this page, so only the served
    // page itself counts.
    return answer.status >= 200 && answer.status < 300;
  } catch {
    return false;
  }
};

const waitForService = async (
  url: string,
  reach: (url: string) => Promise<boolean>,
  log: (line: string) => void,
  healthMs: number,
): Promise<boolean> => {
  const until = Date.now() + healthMs;
  while (Date.now() < until) {
    if (await reach(url)) return true;
    await new Promise(done => setTimeout(done, Math.min(1000, healthMs)));
  }
  log(`no answer from ${url} within ${healthMs / 1000}s`);
  return false;
};

// Each run writes a token of its own into the lock and removes the lock only while that token is
// still there, so a run that took a stale lock over cannot have its lock deleted by the run it
// replaced when that one finally exits.
const takeLock = (checkout: string, now: () => number, log: (line: string) => void): string | null => {
  const lock = join(checkout, LOCK);
  const token = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  mkdirSync(join(checkout, '.artifacts'), { recursive: true });
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner'), token);
    return token;
  } catch {
    let age = 0;
    try {
      age = now() - statSync(lock).mtimeMs;
    } catch {}
    // A killed update must not stop every later one, so an old lock is taken over.
    if (age < LOCK_STALE_MS) {
      log(`another update holds ${lock}`);
      return null;
    }
    log(`taking over a lock ${Math.round(age / 60000)} minutes old`);
    // Two runs can pass the age test together, and only one of them may own the lock.
    rmSync(lock, { recursive: true, force: true });
    try {
      mkdirSync(lock);
    } catch {
      log(`another update took ${lock} over first`);
      return null;
    }
    writeFileSync(join(lock, 'owner'), token);
    return token;
  }
};

export const releaseLock = (checkout: string, token: string): void => {
  const lock = join(checkout, LOCK);
  try {
    if (readFileSync(join(lock, 'owner'), 'utf8') !== token) return;
  } catch {
    return;
  }
  rmSync(lock, { recursive: true, force: true });
};

export async function runUpdate(options: Options = {}): Promise<UpdateResult> {
  const checkout = options.checkout ?? process.env.MISSION_CONTROL_CHECKOUT ?? DEFAULT_CHECKOUT;
  const ref = options.ref ?? process.env.MISSION_CONTROL_REF ?? DEFAULT_REF;
  const unit = options.unit ?? process.env.MISSION_CONTROL_UNIT ?? DEFAULT_UNIT;
  const url = options.url ?? process.env.MISSION_CONTROL_URL ?? DEFAULT_URL;
  const git = options.git ?? spawn;
  const run = options.run ?? spawn;
  const reach = options.reach ?? reachable;
  const healthMs = options.healthMs ?? HEALTH_MS;
  const log = options.log ?? (line => console.log(`[update] ${line}`));
  const now = options.now ?? (() => Date.now());
  const dir = (path: string) => (path ? join(checkout, path) : checkout);

  const line = (...args: string[]) => git('git', args, checkout);
  const work = workState(checkout);
  const saveWork = (): void => {
    try {
      mkdirSync(join(checkout, '.artifacts'), { recursive: true });
      writeFileSync(join(checkout, WORK), `${JSON.stringify(work, null, 2)}\n`);
    } catch (error) {
      log(`could not write ${WORK}: ${(error as Error)?.message ?? String(error)}`);
    }
  };
  // A failure after the checkout moved is a fact about that merge, so it is written down and the
  // next runs stop naming it rather than rebuilding a broken page every five minutes. A health
  // check that fails is not such a fact: the service was restarted on the new build, so the next
  // run must be able to find that build already served rather than skip it for good.
  const fail = (phase: string, error: unknown, commit?: string | null): UpdateResult => {
    const reason = (error as Error)?.message ?? String(error);
    log(`${phase} failed: ${reason}`);
    if (commit) {
      work.failed = { commit, phase };
      saveWork();
    }
    return { action: 'failed', phase, reason };
  };

  const token = takeLock(checkout, now, log);
  if (!token) return { action: 'skip', code: 'locked' };
  try {
    const live = runStatus(join(checkout, RUN_RECORD), now());
    let head: string | null = null;
    let dirty: string[] = [];
    try {
      head = (await line('rev-parse', 'HEAD')).trim();
      dirty = (await line('status', '--porcelain', '--untracked-files=no')).split('\n').map(row => row.slice(3).trim()).filter(Boolean);
    } catch (error) {
      return fail('read', error);
    }

    const early = stopEarly({ run: live, dirty });
    if (early) {
      log(`skipping: ${early.code}${early.reason ? ` (${early.reason})` : ''}`);
      return early;
    }

    let target: string;
    try {
      await line('fetch', '--prune', 'origin', 'main');
      target = (await line('rev-parse', ref)).trim();
    } catch (error) {
      return fail('fetch', error);
    }

    const built = buildCommit(checkout);
    const plan = decideUpdate({ run: live, head, target, built, dirty, failed: work.failed });
    if (plan.action === 'skip') {
      log(`skipping: ${plan.code}${plan.reason ? ` (${plan.reason})` : ''}`);
      return plan;
    }
    if (plan.action === 'up-to-date') {
      // Nothing to build, but a page that stopped answering is still a thing to report: without
      // this look, a restart that never came back would be named once and then read as success.
      log(`already on ${target.slice(0, 7)}`);
      if (!(await reach(url))) {
        const reason = `nothing serves ${url}`;
        log(reason);
        return { action: 'failed', phase: 'health', reason };
      }
      return plan;
    }

    // A Press can land between the first read and here, and the move and the installs below change
    // the files a card's session starts from, so the record is read again before them.
    const starting = (): string | null => {
      const status = runStatus(join(checkout, RUN_RECORD), now());
      return status && !TERMINAL.has(status) ? status : null;
    };
    const started = starting();
    if (started) {
      log(`skipping: active-run (${started}) started during the update`);
      return { action: 'skip', code: 'active-run', reason: started };
    }

    // Regenerated files would block the move and hold nothing worth keeping, so they go first.
    if (plan.move) {
      try {
        if (dirty.length) await line('checkout', '--', '.');
        await line('checkout', '--detach', plan.target);
      } catch (error) {
        const message = (error as Error)?.message ?? String(error);
        if (message.includes('untracked working tree files would be overwritten')) {
          log('skipping: an untracked file sits where main has one');
          return { action: 'skip', code: 'dirty-untracked', reason: message.split('\n').filter(row => row.startsWith('\t')).join(', ') };
        }
        return fail('move', error);
      }
      log(`checkout moved to ${plan.target.slice(0, 7)}`);
    }

    for (const where of ['', 'dashboard']) {
      const lockfile = join(checkout, where, 'package-lock.json');
      if (!existsSync(lockfile)) continue;
      // The fingerprint answers both questions at once: did this move change the lockfile, and did a
      // run that died mid-install leave the tree behind. A tree already installed from this lockfile
      // is skipped, so a retry after a failed build does not reinstall two dependency trees.
      const hash = lockHash(lockfile);
      if (work.installed[where || '.'] === hash) continue;
      const pressed = starting();
      if (pressed) {
        log(`skipping: active-run (${pressed}) started during the update`);
        return { action: 'skip', code: 'active-run', reason: pressed };
      }
      try {
        log(`installing ${where || 'root'} dependencies`);
        // The unit runs with NODE_ENV=production for the build, and npm reads that as "omit dev".
        // The dashboard cannot build without typescript, and card-run imports @mastra/code-sdk,
        // which is a devDependency, at run time. Both are dev dependencies here, so install them.
        await run('npm', ['ci', '--include=dev'], dir(where));
      } catch (error) {
        return fail('install', error);
      }
      work.installed[where || '.'] = hash;
      saveWork();
    }

    // The build and the restart are what disturb the served page, so the record is read once more.
    const arrived = starting();
    if (arrived) {
      log(`skipping: active-run (${arrived}) started during the update`);
      return { action: 'skip', code: 'active-run', reason: arrived };
    }

    try {
      log('building the dashboard');
      await run('npm', ['run', 'build'], dir('dashboard'));
    } catch (error) {
      return fail('build', error, plan.target);
    }

    try {
      log(`restarting ${unit}`);
      await run('systemctl', ['--user', 'restart', unit], checkout);
    } catch (error) {
      return fail('restart', error, plan.target);
    }

    // The restart is what puts the new build on screen, so the record names it from here on. A
    // health check that then fails is reported, but the next run finds the build already served
    // instead of trying to deploy the same merge again.
    const record = { commit: plan.target, previous: head, updatedAt: now(), checkout };
    try {
      writeFileSync(join(checkout, RECORD), `${JSON.stringify(record, null, 2)}\n`);
    } catch (error) {
      return fail('record', error);
    }
    work.failed = null;
    saveWork();

    if (!(await waitForService(url, reach, log, healthMs))) {
      return { action: 'failed', phase: 'health', reason: `${url} did not answer` };
    }
    log(`serving ${plan.target.slice(0, 7)}`);
    return { action: 'updated', commit: plan.target, previous: head, moved: plan.move };
  } finally {
    releaseLock(checkout, token);
  }
}

// The guard names this file, not a suffix of its name, so a symlink to it runs it (a symlink's
// argv keeps the link's path) and an import or a test never does.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const result = await runUpdate();
  process.exitCode = result.action === 'failed' ? 1 : 0;
}
