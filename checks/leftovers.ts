// Nothing is left running in either systemd manager that the box does not ship.
//
// On 6 Dec a proof swept the managers for units named `card-probe-*` and reported nothing left behind,
// while `card-lim-probe-b.service` — a hand-started transient unit running a program from `/tmp` — was
// still active and kept running for two more hours. The proof looked for the name it had chosen instead
// of looking at what was there. The same session left three empty slices behind, and fifty-five
// `jul361test*` slices from before the rebuild were still loaded in the user manager.
//
// So the two things this reads are the ones a name cannot hide: a transient service that is not run by
// a card user, and a slice that no loaded unit needs. Both are how a hand-run experiment stays up.
//
// Run by the server Doctor (`pnpm run server:doctor`) on the box, not in CI: it reads the running
// machine, which a checkout does not have. The pure part takes a snapshot so a test can hand it one.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LEFTOVERS_MESSAGE =
  'nothing may be left running that the box does not ship: a hand-run unit or an empty slice is an experiment someone forgot, and it keeps looking up';

// What one loaded unit looked like when it was asked.
export interface UnitRecord {
  name: string;
  fragmentPath: string;
  user: string;
  activeState: string;
  subState: string;
  slice: string;
  sliceOf: string;
}

export interface LeftoverSnapshot {
  system: UnitRecord[];
  user: UnitRecord[];
  now: string;
}

export interface Finding {
  path: string;
  message: string;
}

// A unit's own slice is the one whose name it carries; `SliceOf` on a slice names its parent.
function isNamedByAnotherUnit(slice: string, records: UnitRecord[]): boolean {
  return records.some(record => record.name !== slice && (record.slice === slice || record.sliceOf === slice));
}

// Every unit the machine starts runs as its own card user (`--uid=card-<role>` in the one sudoers
// wrapper). A transient unit under any other user, or under none, was started by hand.
function isTransient(record: UnitRecord): boolean {
  return record.fragmentPath.includes('/transient/');
}

// Never a silent pass: a snapshot that names no unit has checked nothing.
export function leftoverFindings(snapshot: LeftoverSnapshot): Finding[] {
  const findings: Finding[] = [];
  const records = [...snapshot.system, ...snapshot.user];
  if (records.length === 0) {
    findings.push({
      path: 'systemd',
      message: `${LEFTOVERS_MESSAGE}: no unit was read at all, so nothing was checked`,
    });
    return findings;
  }
  for (const record of records) {
    const service = record.name.endsWith('.service');
    if (service && isTransient(record) && !record.user.startsWith('card-')) {
      findings.push({
        path: record.name,
        message: `${LEFTOVERS_MESSAGE}: it is a transient service running as ${record.user === '' ? 'root' : record.user}, not a card user, so it was started by hand`,
      });
      continue;
    }
    // A stopped slice stays loaded until the manager is reloaded, so only an active one is running.
    if (record.name.endsWith('.slice') && record.name !== '-.slice' && record.activeState === 'active') {
      if (record.fragmentPath === '' && !isNamedByAnotherUnit(record.name, records)) {
        findings.push({
          path: record.name,
          message: `${LEFTOVERS_MESSAGE}: it is an active slice that no loaded unit needs, so 'systemctl stop ${record.name}' clears it`,
        });
      }
    }
  }
  return findings;
}

const SYSTEMCTL_TIMEOUT_MS = 20_000;
const FIELDS = ['Id', 'FragmentPath', 'User', 'ActiveState', 'SubState', 'Slice', 'SliceOf'];

// `systemctl show` prints one block per unit, blank line between, with the properties in its own
// order rather than the order asked for. `list-units` decides which units exist: `show` fabricates a
// record for a unit that is gone, which is how `card.slice` was read as loaded after it had stopped.
function readManager(scope: 'system' | 'user'): UnitRecord[] {
  const prefix = scope === 'user' ? ['--user'] : [];
  const list = spawnSync('systemctl', [...prefix, 'list-units', '--all', '--type=service', '--type=slice', '--plain', '--no-legend', '--no-pager'], {
    encoding: 'utf8',
    timeout: SYSTEMCTL_TIMEOUT_MS,
  });
  if (list.status !== 0) return [];
  const names = list.stdout
    .split('\n')
    .map(line => line.trim().split(' ')[0] ?? '')
    .filter(name => name.endsWith('.service') || name.endsWith('.slice'));
  if (names.length === 0) return [];
  const properties = FIELDS.flatMap(field => ['-p', field]);
  const show = spawnSync('systemctl', [...prefix, 'show', ...properties, '--no-pager', '--', ...names], {
    encoding: 'utf8',
    timeout: SYSTEMCTL_TIMEOUT_MS,
  });
  if (show.status !== 0) return [];
  const records: UnitRecord[] = [];
  for (const block of show.stdout.split('\n\n')) {
    const values = new Map<string, string>();
    for (const line of block.split('\n')) {
      const at = line.indexOf('=');
      if (at > 0) values.set(line.slice(0, at), line.slice(at + 1));
    }
    const name = values.get('Id');
    if (!name) continue;
    records.push({
      name,
      fragmentPath: values.get('FragmentPath') ?? '',
      user: values.get('User') ?? '',
      activeState: values.get('ActiveState') ?? 'unknown',
      subState: values.get('SubState') ?? 'unknown',
      slice: values.get('Slice') ?? '',
      sliceOf: values.get('SliceOf') ?? '',
    });
  }
  return records;
}

export function readLeftovers(): { snapshot: LeftoverSnapshot; findings: Finding[] } {
  const snapshot: LeftoverSnapshot = {
    system: readManager('system'),
    user: readManager('user'),
    now: new Date().toISOString(),
  };
  return { snapshot, findings: leftoverFindings(snapshot) };
}

function main(): void {
  const { findings } = readLeftovers();
  if (findings.length === 0) {
    console.log('Neither systemd manager holds a unit the box does not ship: no hand-run service, no slice nothing needs.');
    return;
  }
  for (const finding of findings) console.error(`${finding.path}: ${finding.message}`);
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
