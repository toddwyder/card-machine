// What a run's own directories have to grant the unit that works in them.
//
// `prepare` makes the run directory, and it makes it as card-machine. The unit that writes there
// runs as someone else — Root as card-root, an owner as card-owner — so the mode alone leaves that
// unit unable to enter it: `/srv/card-runs` gives the agent group traverse and nothing more, and
// that group is shared by every run on the box.
//
// A default ACL on `/srv/card-runs` would carry the grant into every run, so one run's owner could
// write another run's directory. The grant is made per run instead, by the process that made the
// directory, on the directories it made.
//
// One detail decides whether the grant is worth anything: an inherited default entry is clamped by
// the mode its child is created with, so a directory made `0750` inherits `rwx` as `r-x`, and a
// regular file made `0600` inherits nothing at all. Run directories and everything under them are
// made `0770` for that reason. A file that has to stay private — settings, a brief, a host config,
// each of which carries that unit's proxy token or its instructions — keeps its own mode and is
// granted to exactly one user, explicitly.

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync } from 'node:fs';

export const SETFACL = '/usr/bin/setfacl';

/** The mode a run's directories are made with, so an inherited grant keeps all three bits. */
export const RUN_DIRECTORY_MODE = 0o770;

/**
 * Make a directory with the mode the run needs rather than the mode the host allows.
 *
 * `mkdirSync`'s `mode` is a request the umask trims, so `0770` arrives as `0750` on a host with
 * umask 022 and every role in the run would inherit `r-x` where it needed `rwx`. The chmod after
 * the mkdir is what makes the grant worth making.
 */
export function makeDirectory(path: string, mode: number): void {
  mkdirSync(path, { recursive: true, mode });
  chmodSync(path, mode);
}

export type RunRole = 'root' | 'owner' | 'verifier' | 'janitor' | 'seat';

/** The Unix user each role runs as, as `scripts/server/provision-host.ts` creates them. */
export const ROLE_USERS: Record<RunRole, string> = {
  root: 'card-root',
  owner: 'card-owner',
  verifier: 'card-verifier',
  janitor: 'card-janitor',
  seat: 'card-seat',
};

export function roleUser(role: RunRole): string {
  const user = ROLE_USERS[role];
  if (!user) throw new Error(`"${role}" is not a run role.`);
  return user;
}

/**
 * The users on this machine, read without shelling out.
 *
 * A box that was never provisioned has no `card-*` users, and a grant naming a user that is not
 * there fails for a reason that has nothing to do with the run. Those grants are skipped, and the
 * run then fails where the truth is: on the unit it could not start.
 */
export function existingUsers(passwdFile = '/etc/passwd'): Set<string> {
  const users = new Set<string>();
  let text = '';
  try {
    text = readFileSync(passwdFile, 'utf8');
  } catch {
    return users;
  }
  for (const line of text.split('\n')) {
    const separator = line.indexOf(':');
    if (separator > 0) users.add(line.slice(0, separator));
  }
  return users;
}

/**
 * The `setfacl` arguments that give each present role all three bits on a directory this run made,
 * or `null` when none of the roles has a user here.
 *
 * `entry` is the form ACL entries are written in: `u:<user>:<bits>` touches the file itself, and
 * `d:u:<user>:<bits>` decides what everything created inside the directory inherits. Both are
 * needed: without the second, a unit could enter the directory and still fail to make its own agent
 * folder inside it.
 */
export function directoryAccess(
  directory: string,
  roles: RunRole[],
  users: Set<string> = existingUsers(),
): string[] | null {
  if (roles.length === 0) throw new Error('A directory grant has to name at least one role.');
  const present = roles.filter(role => users.has(roleUser(role)));
  if (present.length === 0) return null;
  const entries: string[] = [];
  for (const role of present) {
    entries.push(`u:${roleUser(role)}:rwx`, `d:u:${roleUser(role)}:rwx`);
  }
  return ['-m', entries.join(','), directory];
}

/** The arguments that let one role read a private file this run wrote for it, or read and write it. */
export function fileAccess(
  path: string,
  role: RunRole,
  writes = false,
  users: Set<string> = existingUsers(),
): string[] | null {
  if (!users.has(roleUser(role))) return null;
  return ['-m', `u:${roleUser(role)}:${writes ? 'rw' : 'r'}`, path];
}

/** Applies one argument list. A test swaps this to record calls instead of touching a filesystem. */
export type AclRunner = (argumentsList: string[]) => void;

function runSetfacl(argumentsList: string[]): void {
  const result = spawnSync(SETFACL, argumentsList, { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`setfacl ${argumentsList.join(' ')} failed: ${detail}`);
  }
}

/** Give roles access to a directory this run made, and to everything they make inside it. */
export function addRunAccess(
  directory: string,
  roles: RunRole[],
  runner: AclRunner = runSetfacl,
  users: Set<string> = existingUsers(),
): void {
  const argumentsList = directoryAccess(directory, roles, users);
  if (argumentsList) runner(argumentsList);
}

/** Let one role read a file this run generated for it, or read and write it. */
export function grantFileAccess(
  path: string,
  role: RunRole,
  writes = false,
  runner: AclRunner = runSetfacl,
  users: Set<string> = existingUsers(),
): void {
  const argumentsList = fileAccess(path, role, writes, users);
  if (argumentsList) runner(argumentsList);
}
