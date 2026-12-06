// Write down that a unit keeps failing, where a person will see it.
//
//   node card-service-failed.ts card-machine-mastra.service
//
// Installed by `pnpm run server:units` as a systemd oneshot (a template, so any unit
// can be its instance) that runs when a watched unit fails (`OnFailure=`). It reads
// how many times the unit has started and what it did last, appends one line to the
// evidence directory, and puts the same line in the journal under a tag a person
// can grep. `checks/service-health.ts` reads the files for `pnpm run server:doctor`.
// It changes no unit's state: the unit still restarts itself, this only makes the
// restart visible.
//
// The same template is installed in both managers. The system manager owns the proxy;
// mission control is ubuntu's user unit, and its OnFailure= can only start a unit in
// the user manager, which runs as ubuntu and cannot write /srv/card-evidence. So the
// scope decides where the line goes: the system manager's units are recorded in the
// evidence directory, and a user unit is recorded where its own user can write.
//
// It is TypeScript like every other code file on this machine, and it runs from
// /usr/local/lib owned by root, because root executing a script out of the
// ubuntu-writable checkout is how the stray proxy of 5 Dec was started.

import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const UNIT_TYPES = ['.service', '.target', '.timer'];
const LOG_NAME = 'card-service-failures.log';

const named = process.argv[2] ?? '';
if (named === '') {
  console.error('card-service-failed: no unit named; nothing recorded');
  process.exit(64);
}

// `%N` drops the type suffix, so the instance name arrives without `.service`.
const unit = UNIT_TYPES.some(type => named.endsWith(type)) ? named : `${named}.service`;

const systemctl = (args: string[]): string | undefined => {
  const result = spawnSync('systemctl', args, { encoding: 'utf8' });
  if (result.error) return undefined;
  if (result.status !== 0) return undefined;
  return result.stdout.trim();
};

// Which manager knows this unit. `systemctl show` without `--user` asks the system
// manager, and answering `not-found` there means the unit belongs to the user manager.
// Inside a user service that is the only way to tell: XDG_RUNTIME_DIR is set for both.
const loadState = systemctl(['show', unit, '-p', 'LoadState', '--value']);
const userScope = loadState === 'not-found';
const manager = userScope ? ['--user'] : [];

const value = (property: string): string => systemctl([...manager, 'show', unit, '-p', property, '--value']) ?? 'unknown';

const started = value('ExecMainStartTimestamp');
const state = systemctl([...manager, 'show', unit, '-p', 'ActiveState', '-p', 'SubState', '--value']);

const auditDirectory = userScope
  ? join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state'), 'card-machine')
  : '/srv/card-evidence';
const auditFile = join(auditDirectory, LOG_NAME);

const at = `${new Date().toISOString().slice(0, 19)}Z`;
const line = `${at} ${unit} failed: NRestarts=${value('NRestarts')} Result=${value('Result')} MainPID=${value('MainPID')} state=${state === undefined ? 'unknown' : state.split('\n').join('/')} started=${started} scope=${userScope ? 'user' : 'system'}`;

// The same line goes to the journal (tagged, for a person grepping) and to the file the
// Doctor reads through `checks/service-health.ts`. The journal copy is for a human, not the check.
console.log(`card-service-failed: ${line}`);
try {
  mkdirSync(auditDirectory, { recursive: true });
} catch {
  // The append below says so; a directory this account may not create is the case it reports.
}
try {
  appendFileSync(auditFile, `${line}\n`);
} catch {
  console.error(`card-service-failed: could not append to ${auditFile}`);
}
