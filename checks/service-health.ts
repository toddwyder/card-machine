// A service that is restarting itself is not a service that is working.
//
// On 5 Dec the Command Code proxy could not bind its port for 25 hours and restarted 10,450 times.
// Every merge-time deploy called that success, because `systemctl is-active` is true in the half
// second before the bind fails, and nothing else ever looked. The units no longer restart for ever:
// their own start limit stops a crash loop inside a minute, and systemd leaves the unit `failed`
// with "Start request repeated too quickly" in its journal. This check reads that state, and reads
// the limit the running unit actually carries, so a loop is named rather than survived.
//
// Run by the server Doctor (`pnpm run server:doctor`) on the box, not in CI: it reads the running
// machine, which a checkout does not have. The pure part takes a snapshot so a test can hand it one.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVICE_HEALTH_MESSAGE =
  'a long-lived service has to be running, not cycling: a restart loop is a broken service that still looks up';

// The same words systemd puts in the journal when it refuses to start a unit again, so a person
// reading this line can find the rest of the story.
export const START_LIMIT_MESSAGE =
  "the unit stopped restarting itself ('Start request repeated too quickly'), so it stays down until 'systemctl reset-failed' clears it";

// What one unit looked like when it was asked. `startLimitInterval` is what the running unit
// carries, not what the checkout says: a box still set to 0 keeps the blind spot this check is for.
export interface UnitSample {
  name: string;
  activeState: string;
  subState: string;
  nRestarts: number;
  result: string;
  startLimitInterval: string;
}

export interface HealthSnapshot {
  units: UnitSample[];
  now: string;
}

export interface Finding {
  path: string;
  message: string;
}

// Units whose whole job is to stay up. Both are system units now, and neither runs as a person:
// the proxy runs as card-machine, which holds the keys, and mission control as card-view, which
// holds nothing. Mission control moved out of the operator's user manager because a unit under it
// could be restarted by any process running as ubuntu, with no privileged step at all.
export const LONG_LIVED_UNITS: Array<{ name: string; scope: 'system' | 'user' }> = [
  { name: 'card-machine-mastra.service', scope: 'system' },
  { name: 'card-machine-run-view.service', scope: 'system' },
];

// `NRestarts` counts every restart since the unit last started, so on its own it says nothing about
// what is happening now: the proxy had restarted 6 times over a day of ordinary work. It is carried
// into the message as context; being `failed` is what names a loop.
//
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
  for (const unit of snapshot.units) {
    // systemd prints `StartLimitIntervalUSec=0` when the limit is off, and any other length when it
    // is on, so the value is compared to 0 and not parsed.
    if (unit.startLimitInterval === '0') {
      findings.push({
        path: unit.name,
        message: `${SERVICE_HEALTH_MESSAGE}: it carries StartLimitIntervalSec=0, so a crash loop is restarted for ever instead of stopped`,
      });
    }
    if (unit.activeState !== 'active' || unit.subState !== 'running') {
      const stopped = unit.activeState === 'failed' ? `; ${START_LIMIT_MESSAGE}` : '';
      findings.push({
        path: unit.name,
        message: `${SERVICE_HEALTH_MESSAGE}: it is ${unit.activeState}/${unit.subState} (last result ${unit.result} after ${String(unit.nRestarts)} restarts), not active/running${stopped}`,
      });
    }
  }
  return findings;
}

const SYSTEMCTL_TIMEOUT_MS = 10_000;
const FIELDS = ['ActiveState', 'SubState', 'NRestarts', 'Result', 'StartLimitIntervalUSec'];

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
    startLimitInterval: values.get('StartLimitIntervalUSec') ?? 'unknown',
  };
}

// The units are a parameter so the same reader can be pointed at a scratch unit while a proof runs;
// the Doctor calls it with no argument and gets this box's own services.
export interface HealthOptions {
  units?: Array<{ name: string; scope: 'system' | 'user' }>;
}

export function readServiceHealth(options: HealthOptions = {}): { snapshot: HealthSnapshot; findings: Finding[] } {
  const watched = options.units ?? LONG_LIVED_UNITS;
  const units = watched.map(unit => sampleUnit(unit.name, unit.scope));
  const snapshot: HealthSnapshot = { units, now: new Date().toISOString() };
  return { snapshot, findings: serviceHealthFindings(snapshot) };
}

function main(): void {
  const { findings } = readServiceHealth();
  if (findings.length === 0) {
    console.log('Every long-lived service is up, not cycling, and carries a start limit that stops a loop.');
    return;
  }
  for (const finding of findings) console.error(`${finding.path}: ${finding.message}`);
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
