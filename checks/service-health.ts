// A service that is restarting itself is not a service that is working.
//
// On 5 Dec the Command Code proxy could not bind its port for 25 hours and restarted 10,450 times.
// Every merge-time deploy called that success, because `systemctl is-active` is true in the half
// second before the bind fails, and nothing else ever looked. The unit's own `OnFailure=` now runs
// `card-service-failed@.service`, which writes one line per failure to
// /srv/card-evidence/card-service-failures.log; this check reads those lines and the counters
// systemd keeps, so a loop is named rather than survived.
//
// Run by the server Doctor (`pnpm run server:doctor`) on the box, not in CI: it reads the running
// machine, which a checkout does not have. The pure part takes a snapshot so a test can hand it one.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVICE_HEALTH_MESSAGE =
  'a long-lived service has to be running, not cycling: a restart loop is a broken service that still looks up';

// What one unit looked like when it was asked.
export interface UnitSample {
  name: string;
  activeState: string;
  subState: string;
  nRestarts: number;
  result: string;
}

// One line the failure recorder wrote.
export interface FailureRecord {
  at: string;
  unit: string;
}

export interface HealthSnapshot {
  units: UnitSample[];
  failures: FailureRecord[];
  now: string;
}

export interface Finding {
  path: string;
  message: string;
}

// This many recorded failures inside the window means the unit is failing repeatedly even if every
// sample of it happens to land while it is briefly up again.
export const FAILURE_BURST = 3;
export const FAILURE_WINDOW_SECONDS = 3600;

// `NRestarts` counts every restart since the unit last started, so on its own it says nothing about
// what is happening now: the proxy had restarted 6 times over a day of ordinary work. It is carried
// into the message as context; the recorded failures with their times are what name a loop.

// Units whose whole job is to stay up. Mission control is ubuntu's user unit; the proxy is a system
// unit, because it holds the Command Code key as a credential.
export const LONG_LIVED_UNITS: Array<{ name: string; scope: 'system' | 'user' }> = [
  { name: 'card-machine-mastra.service', scope: 'system' },
  { name: 'card-machine-run-view.service', scope: 'user' },
];

export const FAILURE_LOG = '/srv/card-evidence/card-service-failures.log';

// The recorder's own file for a unit in ubuntu's user manager: that manager runs as ubuntu and
// cannot write /srv/card-evidence, which belongs to card-machine. A reader that only looked at the
// evidence directory would never see mission control fail.
export const USER_FAILURE_LOG = '/home/ubuntu/.local/state/card-machine/card-service-failures.log';

// `2026-12-06T00:57:07Z probe-crashloop.service failed: NRestarts=0 Result=exit-code …`
//
// Read by splitting on spaces rather than by matching a pattern: the recorder writes the format, so
// the reader can say exactly what it expects and skip anything else.
export function parseFailureLines(text: string): FailureRecord[] {
  const found: FailureRecord[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(' ');
    if (fields.length < 2) continue;
    const at = fields[0]!;
    const unit = fields[1]!;
    if (!at.endsWith('Z')) continue;
    if (Number.isNaN(Date.parse(at))) continue;
    if (!unit.endsWith('.service')) continue;
    found.push({ at, unit });
  }
  return found;
}

// Never a silent pass: a snapshot that names no unit has checked nothing.
export function serviceHealthFindings(snapshot: HealthSnapshot): Finding[] {
  const findings: Finding[] = [];
  if (snapshot.units.length === 0) {
    findings.push({
      path: 'systemd',
      message: `${SERVICE_HEALTH_MESSAGE}: no unit was read at all, so nothing was checked`,
    });
    return findings;
  }
  const now = Date.parse(snapshot.now);
  for (const unit of snapshot.units) {
    if (unit.activeState !== 'active' || unit.subState !== 'running') {
      findings.push({
        path: unit.name,
        message: `${SERVICE_HEALTH_MESSAGE}: it is ${unit.activeState}/${unit.subState} (last result ${unit.result}), not active/running`,
      });
      continue;
    }
    const recent = snapshot.failures.filter(failure => {
      if (failure.unit !== unit.name) return false;
      const at = Date.parse(failure.at);
      return !Number.isNaN(at) && (Number.isNaN(now) || now - at <= FAILURE_WINDOW_SECONDS * 1000);
    });
    if (recent.length >= FAILURE_BURST) {
      findings.push({
        path: unit.name,
        message: `${SERVICE_HEALTH_MESSAGE}: the failure recorder wrote it down ${String(recent.length)} times in the last ${String(FAILURE_WINDOW_SECONDS / 60)} minutes (it has restarted ${String(unit.nRestarts)} times in all), most recently ${recent[recent.length - 1]!.at}`,
      });
    }
  }
  return findings;
}

const SYSTEMCTL_TIMEOUT_MS = 10_000;
const FIELDS = ['ActiveState', 'SubState', 'NRestarts', 'Result'];

// One `Key=value` per line, which is what systemd prints and what this reader splits on.
function readFields(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at === -1) continue;
    values.set(line.slice(0, at), line.slice(at + 1));
  }
  return values;
}

function sampleUnit(name: string, scope: 'system' | 'user'): UnitSample {
  const properties = FIELDS.flatMap(field => ['-p', field]);
  const args = scope === 'user' ? ['--user', 'show', name, ...properties] : ['show', name, ...properties];
  const result = spawnSync('systemctl', args, { encoding: 'utf8', timeout: SYSTEMCTL_TIMEOUT_MS });
  const values = readFields(result.status === 0 ? result.stdout : '');
  const restarts = Number(values.get('NRestarts') ?? '0');
  return {
    name,
    activeState: values.get('ActiveState') ?? 'unknown',
    subState: values.get('SubState') ?? 'unknown',
    nRestarts: Number.isFinite(restarts) ? restarts : 0,
    result: values.get('Result') ?? 'unknown',
  };
}

// A failure record on disk. `readable: false` means it exists but this account could not read it, so
// a loop in that unit would be invisible; `present: false` means nothing has failed there yet.
export interface FailureLog {
  path: string;
  records: FailureRecord[];
  readable: boolean;
}

// The recorder runs as root for a system unit, so its log sits where only root can read it. The user
// manager's recorder runs as ubuntu and writes a log ubuntu owns. Read each the way it can be read:
// the shared evidence file through sudo, anything else directly.
export function readFailureLog(path: string = FAILURE_LOG): FailureLog {
  const privileged = path === FAILURE_LOG;
  if (!privileged) {
    try {
      return { path, records: parseFailureLines(readFileSync(path, 'utf8')), readable: true };
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'ENOENT') return { path, records: [], readable: true };
      return { path, records: [], readable: false };
    }
  }
  const result = spawnSync('sudo', ['-n', 'cat', path], { encoding: 'utf8', timeout: SYSTEMCTL_TIMEOUT_MS });
  if (result.status !== 0) {
    // Nothing has failed yet is not the same as cannot be read: on a fresh box the recorder has never
    // written a line, and saying "cannot be read" there would fail a healthy box forever.
    if ((result.stderr ?? '').includes('No such file')) return { path, records: [], readable: true };
    return { path, records: [], readable: false };
  }
  return { path, records: parseFailureLines(result.stdout), readable: true };
}

// The units and the records are parameters so the same reader can be pointed at a scratch unit while
// a proof runs; the Doctor calls it with no argument and gets this box's own services.
export interface HealthOptions {
  units?: Array<{ name: string; scope: 'system' | 'user' }>;
  failureLogs?: string[];
}

export function readServiceHealth(options: HealthOptions = {}): { snapshot: HealthSnapshot; findings: Finding[] } {
  const watched = options.units ?? LONG_LIVED_UNITS;
  // Both managers, because a unit's OnFailure runs in the same manager as the unit: mission control is
  // ubuntu's user unit and writes its failures to its own log, the proxy writes to the evidence dir.
  const logs = (options.failureLogs ?? [FAILURE_LOG, USER_FAILURE_LOG]).map(path => readFailureLog(path));
  const units = watched.map(unit => sampleUnit(unit.name, unit.scope));
  const snapshot: HealthSnapshot = {
    units,
    failures: logs.flatMap(log => log.records),
    now: new Date().toISOString(),
  };
  const findings = serviceHealthFindings(snapshot);
  for (const log of logs) {
    if (log.readable) continue;
    findings.push({
      path: log.path,
      message: `${SERVICE_HEALTH_MESSAGE}: the failure record could not be read, so a crash loop would not be seen`,
    });
  }
  return { snapshot, findings };
}

function main(): void {
  const { findings } = readServiceHealth();
  if (findings.length === 0) {
    console.log('Every long-lived service is up, and none of them is cycling.');
    return;
  }
  for (const finding of findings) console.error(`${finding.path}: ${finding.message}`);
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
