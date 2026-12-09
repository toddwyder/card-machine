// The server keeps its own services alive, and stops a broken one. A killed runner, mission
// control or mastra server has to come back without a person, so systemd restarts it and caps
// its memory so one runaway process cannot take the box. A service that fails on every start is
// a different thing: restarted every five seconds for ever, it never reaches `failed` and looks
// up the whole time. On 5 Dec the proxy could not bind its port for 25 hours and restarted
// 10,450 times. So the units carry systemd's own start limit as well: a few starts inside a
// minute come back, a crash loop is stopped and left in `failed` where anyone can see it. The
// units are checked in so CI can hold them to that, and the installer on the box copies them.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const UNITS_DIRECTORY = 'scripts/server/units';

export const UNIT_MESSAGE =
  'a server unit has to come back by itself: Restart=always, RestartSec=5 and a MemoryMax';

// A crash loop is stopped by systemd's own start limit rather than by a check that watches it.
// The window has to be longer than a few restarts apart, or the limit can never be reached:
// with RestartSec=5, systemd's default 10 s window holds at most three starts.
export const START_LIMIT_MESSAGE =
  'a server unit has to stop a crash loop instead of cycling for ever: StartLimitIntervalSec=60 and StartLimitBurst=5, never StartLimitIntervalSec=0';

// A unit that signals only its main process leaves its children running after a stop or a forced
// kill. On 6 Dec the GitHub runner's installer base unit carried KillMode=process, so the listener
// that holds the runner's GitHub session outlived the unit; the unit still answered `active` while
// every new listener died with "A session for this runner already exists", and the runner took no
// jobs for 14.5 hours. The whole cgroup has to be signalled, or nothing guarantees a child dies
// with the unit that owns it.
export const KILL_MODE_MESSAGE =
  'a server unit has to take its children with it: KillMode=control-group (or mixed), never KillMode=process';

export const KILL_MODES_THAT_TAKE_CHILDREN = ['control-group', 'mixed'];

// One of these units is allowed to run one line with privileges the service user does not have. A
// `+` or `!` prefix on an Exec line is systemd's way of saying "not as the service user": `+` is
// full privileges, which for a unit started by init is root. That is the same power as installing a
// unit by hand, so a merged unit file is a way to run anything as root, and the gate has to name
// exactly what may do it.
//
// The one entry is the repair step from 7 Dec: the installed deploy tool is a loader, and if it is
// missing or stale nothing can deploy, so a merge cannot fix it. The proxy asks systemd to run this
// line as root before it starts, which copies the loader out of the release `current` names and only
// after the copy answers its handshake. It is pinned by its whole text, so changing what root runs
// fails the gate instead of shipping. Two things follow from that: the line is required (a box
// without it has no repair, which is the failure this closes), and no other unit and no other line
// may carry the prefix.
export const PRIVILEGED_PREFIXES = ['+', '!'];

// Every prefix systemd lets an Exec line carry, so `-+node …` is read as privileged and not as a
// line that happens to start with a dash.
const EXEC_PREFIX_CHARACTERS = '-@:+!';

const privilegePrefix = (value: string): string | undefined => {
  let index = 0;
  while (index < value.length && EXEC_PREFIX_CHARACTERS.includes(value[index]!)) {
    if (PRIVILEGED_PREFIXES.includes(value[index]!)) return value.slice(0, index + 1);
    index += 1;
  }
  return undefined;
};

export const REPAIR_UNIT = 'card-machine-mastra.service';

export const REPAIR_DIRECTIVE =
  'ExecStartPre=-+/usr/local/bin/node /srv/card-machine/current/scripts/server/install-tool.ts';

export const PRIVILEGED_MESSAGE =
  'a unit may run as root only through the one pinned repair line in the proxy unit; no other directive may start with + or ! and no unit may set User=root';

export const ALLOWED_PRIVILEGED_DIRECTIVES = new Map([[`${UNITS_DIRECTORY}/${REPAIR_UNIT}`, REPAIR_DIRECTIVE]]);

export const REQUIRED_UNITS = [
  'card-machine-run-view.service',
  'card-machine-mastra.service',
  'actions.runner.toddwyder-card-machine.card-machine-vps.service.d/override.conf',
];

// A unit's memory must not reach a disk. MemorySwapMax=0 keeps it out of swap. LimitCORE=1, not 0,
// keeps it out of a core dump: when core_pattern pipes to a program (apport here), the kernel ignores
// RLIMIT_CORE except the value 1, which aborts the dump before the program runs (do_coredump in
// fs/coredump.c, and core(5)). A process that lowers its own soft limit to 0 reopens the pipe.
export const MEMORY_TO_DISK = new Map([
  ['LimitCORE', '1'],
  ['MemorySwapMax', '0'],
]);

export const MEMORY_TO_DISK_MESSAGE = 'a server unit must keep its memory off disk: LimitCORE=1 and MemorySwapMax=0';

export const START_LIMIT_INTERVAL_SEC = '60';
export const START_LIMIT_BURST = '5';

export interface UnitEntry {
  section: string;
  key: string;
  value: string;
}

export interface Finding {
  path: string;
  message: string;
}

// systemd's own file format, read without patterns: comments and blank lines, [section]
// headers, then one key=value per line.
export function parseUnitText(text: string): UnitEntry[] {
  const entries: UnitEntry[] = [];
  let section = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim();
      continue;
    }
    const equals = line.indexOf('=');
    if (equals === -1) {
      entries.push({ section, key: line, value: '' });
      continue;
    }
    entries.push({ section, key: line.slice(0, equals).trim(), value: line.slice(equals + 1).trim() });
  }
  return entries;
}

export function valueOf(entries: UnitEntry[], section: string, key: string): string | undefined {
  for (const entry of entries) {
    if (entry.section === section && entry.key === key) return entry.value;
  }
  return undefined;
}

function filesUnder(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(path));
    else if (entry.isFile()) found.push(path);
  }
  return found.sort();
}

function normalise(root: string, path: string) {
  return relative(root, path).replaceAll('\\', '/');
}

function checkOne(root: string, path: string): Finding[] {
  const name = normalise(root, path);
  const entries = parseUnitText(readFileSync(path, 'utf8'));
  const findings: Finding[] = [];
  const add = (message: string) => findings.push({ path: name, message });
  const dropIn = name.includes('.service.d/');

  // `StartLimitIntervalSec=0` turns the limit off, which is how a unit that can never start
  // cycles for ever and still answers `systemctl is-active`. The pair only trips when the
  // window is longer than a few restarts apart, so both halves are checked by value.
  const limit = valueOf(entries, 'Unit', 'StartLimitIntervalSec');
  if (limit === '0') {
    add(`[Unit] StartLimitIntervalSec is 0, which turns systemd's start limit off, so a crash loop never reaches failed; ${START_LIMIT_MESSAGE}`);
  } else if (limit !== START_LIMIT_INTERVAL_SEC) {
    add(`[Unit] StartLimitIntervalSec is ${limit ?? 'missing'}; ${START_LIMIT_MESSAGE}`);
  }

  const burst = valueOf(entries, 'Unit', 'StartLimitBurst');
  if (burst !== START_LIMIT_BURST) {
    add(`[Unit] StartLimitBurst is ${burst ?? 'missing'}; ${START_LIMIT_MESSAGE}`);
  }

  const restart = valueOf(entries, 'Service', 'Restart');
  if (restart !== 'always') add(`[Service] Restart is ${restart ?? 'missing'}; ${UNIT_MESSAGE}`);

  const restartSec = valueOf(entries, 'Service', 'RestartSec');
  if (restartSec !== '5') add(`[Service] RestartSec is ${restartSec ?? 'missing'}; ${UNIT_MESSAGE}`);

  const memoryMax = valueOf(entries, 'Service', 'MemoryMax');
  if (!memoryMax) add(`[Service] MemoryMax is missing; ${UNIT_MESSAGE}`);
  else if (memoryMax === 'infinity') add(`[Service] MemoryMax is infinity, which caps nothing; ${UNIT_MESSAGE}`);

  // systemd applies a key's last assignment, so every one has to be the required value.
  for (const [key, required] of MEMORY_TO_DISK) {
    const values = entries.filter(entry => entry.section === 'Service' && entry.key === key).map(entry => entry.value);
    if (values.length === 0) add(`[Service] ${key} is missing; ${MEMORY_TO_DISK_MESSAGE}`);
    for (const value of values.filter(value => value !== required)) add(`[Service] ${key} is ${value || 'empty'}; ${MEMORY_TO_DISK_MESSAGE}`);
  }

  const killMode = valueOf(entries, 'Service', 'KillMode');
  if (!killMode) add(`[Service] KillMode is missing; ${KILL_MODE_MESSAGE}`);
  else if (!KILL_MODES_THAT_TAKE_CHILDREN.includes(killMode)) {
    add(`[Service] KillMode is ${killMode}, which signals only the main process, so a child outlives the unit; ${KILL_MODE_MESSAGE}`);
  }

  for (const entry of entries) {
    if (entry.section !== 'Service' || entry.key !== 'LoadCredentialEncrypted') continue;
    const colon = entry.value.indexOf(':');
    if (colon === -1) continue;
    const file = entry.value.slice(colon + 1);
    if (file.startsWith('/')) continue;
    // systemd 255 does not append .cred to a plain filename, and a credential it cannot find is
    // absent rather than an error, so a missing suffix turns into a service that starts without it.
    if (!file.endsWith('.cred')) {
      add(`[Service] LoadCredentialEncrypted reads ${file} without the .cred suffix, which systemd loads as nothing`);
    }
  }

  // Anything that starts with a privilege prefix runs outside the service user, which for a unit
  // started by init means root. The prefixes combine and their order does not matter (`-+` means
  // "run as root and do not fail the unit if it does not work"), so every leading prefix character
  // is read, not only the first. Only the pinned repair line may carry one, and only in its own unit.
  const allowed = ALLOWED_PRIVILEGED_DIRECTIVES.get(name);
  const privileged: string[] = [];
  for (const entry of entries) {
    if (entry.section !== 'Service' || !entry.key.startsWith('Exec')) continue;
    const prefix = privilegePrefix(entry.value);
    if (prefix === undefined) continue;
    const directive = `${entry.key}=${entry.value}`;
    privileged.push(directive);
    if (directive === allowed) continue;
    add(`[Service] ${entry.key} starts with ${prefix}, which runs it with privileges the service user does not have; ${PRIVILEGED_MESSAGE}`);
  }
  if (allowed !== undefined && !privileged.includes(allowed)) {
    add(`[Service] the repair line is missing, so the box cannot repair its own deploy tool; expected ${allowed}`);
  }
  const serviceUser = valueOf(entries, 'Service', 'User');
  const serviceGroup = valueOf(entries, 'Service', 'Group');
  if (serviceUser === 'root' || serviceGroup === 'root') {
    add(`[Service] User or Group is root, which runs the whole unit as root; ${PRIVILEGED_MESSAGE}`);
  }

  if (!dropIn) {
    const execStart = valueOf(entries, 'Service', 'ExecStart');
    if (!execStart) add(`[Service] ExecStart is missing; ${UNIT_MESSAGE}`);
    const wantedBy = valueOf(entries, 'Install', 'WantedBy');
    if (!wantedBy) add(`[Install] WantedBy is missing, so nothing starts this unit at boot; ${UNIT_MESSAGE}`);
  }
  return findings;
}

export function checkUnits(root = process.cwd()): Finding[] {
  const directory = join(root, UNITS_DIRECTORY);
  const findings: Finding[] = [];
  for (const required of REQUIRED_UNITS) {
    if (!existsSync(join(root, UNITS_DIRECTORY, required))) {
      findings.push({ path: `${UNITS_DIRECTORY}/${required}`, message: `the server unit is missing; ${UNIT_MESSAGE}` });
    }
  }
  if (!existsSync(directory) || !statSync(directory).isDirectory()) return findings;

  for (const path of filesUnder(directory)) {
    const name = normalise(root, path);
    if (name.endsWith('.service') || name.endsWith('.conf')) findings.push(...checkOne(root, path));
  }
  return findings;
}

function main() {
  const findings = checkUnits();
  if (findings.length) {
    for (const finding of findings) console.error(`${finding.path}: ${finding.message}`);
    process.exitCode = 1;
    return;
  }
  console.log('Every server unit restarts itself, stops a crash loop instead of cycling, and carries a memory cap.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
