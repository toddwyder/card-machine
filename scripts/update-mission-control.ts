#!/usr/bin/env node
// Moves mission control's checkout onto main as GitHub has it, builds the dashboard it serves, and
// restarts the service on that build. A merge is therefore the whole deploy: nobody has to pull on
// the server or rebuild by hand, and the version Todd presses Start on is the version on main.
//
// It runs from the checkout it updates, which is why every path below is absolute and the git
// commands name the checkout explicitly. It is safe to run again at any time: a checkout already on
// main with a matching build record is left alone, and a failed phase leaves the old build serving.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  return { action: 'update', target, move: head !== target };
}

/** The status in a run record, or null when there is no record. An unreadable one counts as live. */
export function runStatus(file: string): string | null {
  if (!existsSync(file)) return null;
  try {
    const record = JSON.parse(readFileSync(file, 'utf8')) as { status?: unknown };
    return typeof record.status === 'string' ? record.status : 'unreadable';
  } catch {
    return 'unreadable';
  }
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

const reachable = async (url: string): Promise<boolean> => {
  try {
    const answer = await fetch(url, { redirect: 'manual' });
    return answer.status < 500;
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

const takeLock = (checkout: string, now: () => number, log: (line: string) => void): boolean => {
  const lock = join(checkout, LOCK);
  mkdirSync(join(checkout, '.artifacts'), { recursive: true });
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, 'pid'), String(process.pid));
    return true;
  } catch {
    let age = 0;
    try {
      age = now() - statSync(lock).mtimeMs;
    } catch {}
    // A killed update must not stop every later one, so an old lock is taken over.
    if (age < LOCK_STALE_MS) {
      log(`another update holds ${lock}`);
      return false;
    }
    log(`taking over a lock ${Math.round(age / 60000)} minutes old`);
    rmSync(lock, { recursive: true, force: true });
    mkdirSync(lock);
    writeFileSync(join(lock, 'pid'), String(process.pid));
    return true;
  }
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
  const fail = (phase: string, error: unknown): UpdateResult => {
    const reason = (error as Error)?.message ?? String(error);
    log(`${phase} failed: ${reason}`);
    return { action: 'failed', phase, reason };
  };

  if (!takeLock(checkout, now, log)) return { action: 'skip', code: 'locked' };
  try {
    const live = runStatus(join(checkout, RUN_RECORD));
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
    const plan = decideUpdate({ run: live, head, target, built, dirty });
    if (plan.action === 'skip') {
      log(`skipping: ${plan.code}${plan.reason ? ` (${plan.reason})` : ''}`);
      return plan;
    }
    if (plan.action === 'up-to-date') {
      log(`already on ${target.slice(0, 7)}`);
      return plan;
    }

    // Regenerated files would block the move and hold nothing worth keeping, so they go first.
    if (plan.move) {
      try {
        if (dirty.length) await line('checkout', '--', '.');
        await line('checkout', '--detach', plan.target);
      } catch (error) {
        return fail('move', error);
      }
      log(`checkout moved to ${plan.target.slice(0, 7)}`);
    }

    for (const where of ['', 'dashboard']) {
      const lockfile = join(where || '.', 'package-lock.json');
      if (!existsSync(join(checkout, lockfile))) continue;
      let changed = true;
      if (head && plan.move) {
        try {
          changed = (await line('diff', '--name-only', head, plan.target, '--', lockfile)).trim() !== '';
        } catch {}
      }
      if (!changed) continue;
      try {
        log(`installing ${where || 'root'} dependencies`);
        await run('npm', ['ci'], dir(where));
      } catch (error) {
        return fail('install', error);
      }
    }

    try {
      log('building the dashboard');
      await run('npm', ['run', 'build'], dir('dashboard'));
    } catch (error) {
      return fail('build', error);
    }

    try {
      log(`restarting ${unit}`);
      await run('systemctl', ['--user', 'restart', unit], checkout);
    } catch (error) {
      return fail('restart', error);
    }

    if (!(await waitForService(url, reach, log, healthMs))) return fail('health', `${url} did not answer`);

    const record = { commit: plan.target, previous: head, updatedAt: now(), checkout };
    try {
      writeFileSync(join(checkout, RECORD), `${JSON.stringify(record, null, 2)}\n`);
    } catch (error) {
      return fail('record', error);
    }
    log(`serving ${plan.target.slice(0, 7)}`);
    return { action: 'updated', commit: plan.target, previous: head, moved: plan.move };
  } finally {
    rmSync(join(checkout, LOCK), { recursive: true, force: true });
  }
}

if (process.argv[1]?.endsWith('update-mission-control.ts') || process.argv[1]?.endsWith('update-mission-control.js')) {
  const result = await runUpdate();
  process.exitCode = result.action === 'failed' ? 1 : 0;
}
