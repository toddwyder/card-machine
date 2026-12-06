// The server keeps its own services alive. A killed runner, mission control or mastra
// server has to come back without a person: systemd restarts it, never gives up, and
// caps its memory so one runaway process cannot take the box. The units are checked in
// so CI can hold them to that, and the installer on the box copies these files.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const UNITS_DIRECTORY = 'scripts/server/units';

export const UNIT_MESSAGE =
  'a server unit has to come back by itself: Restart=always, RestartSec=5, StartLimitIntervalSec=0 and a MemoryMax';

export const REQUIRED_UNITS = [
  'card-machine-run-view.service',
  'card-machine-mastra.service',
  'actions.runner.toddwyder-card-machine.card-machine-vps.service.d/override.conf',
];

// A unit that fails on every start is restarted by systemd every five seconds and stays
// invisible: `Restart=always` with `StartLimitIntervalSec=0` means it never reaches
// `failed`. Each long-lived unit names this recorder in `OnFailure=`, and the recorder
// writes the failure where a person reads it.
export const FAILURE_UNIT = 'card-service-failed@';

export const FAILURE_MESSAGE =
  'a long-lived unit names OnFailure=card-service-failed@%N.service, so a crash loop is written down instead of hidden by its restarts';

// The recorder is not a service. It runs once, writes a line and exits, so the four
// restart rules would be wrong for it; it is held to one-shot rules of its own.
export const RECORDER_UNIT = 'card-service-failed@.service';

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
  const recorder = name.endsWith(RECORDER_UNIT);

  if (recorder) {
    checkRecorder(entries, add);
    return findings;
  }

  const limit = valueOf(entries, 'Unit', 'StartLimitIntervalSec');
  if (limit !== '0') add(`[Unit] StartLimitIntervalSec is ${limit ?? 'missing'}; ${UNIT_MESSAGE}`);

  const restart = valueOf(entries, 'Service', 'Restart');
  if (restart !== 'always') add(`[Service] Restart is ${restart ?? 'missing'}; ${UNIT_MESSAGE}`);

  const restartSec = valueOf(entries, 'Service', 'RestartSec');
  if (restartSec !== '5') add(`[Service] RestartSec is ${restartSec ?? 'missing'}; ${UNIT_MESSAGE}`);

  const memoryMax = valueOf(entries, 'Service', 'MemoryMax');
  if (!memoryMax) add(`[Service] MemoryMax is missing; ${UNIT_MESSAGE}`);
  else if (memoryMax === 'infinity') add(`[Service] MemoryMax is infinity, which caps nothing; ${UNIT_MESSAGE}`);

  // Self-healing is only half the rule. Silence is the other half: a unit that fails on
  // every start comes back every five seconds and never reaches `failed`, so nothing on
  // the box would ever say so. `OnFailure=` is the one systemd event that survives that,
  // and it fires in the same manager as the unit, so both managers install the recorder
  // template and every watched unit names it.
  const onFailure = valueOf(entries, 'Unit', 'OnFailure');
  if (onFailure !== `${FAILURE_UNIT}%N.service`) {
    add(`[Unit] OnFailure is ${onFailure ?? 'missing'}; ${FAILURE_MESSAGE}`);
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

  if (!dropIn) {
    const execStart = valueOf(entries, 'Service', 'ExecStart');
    if (!execStart) add(`[Service] ExecStart is missing; ${UNIT_MESSAGE}`);
    const wantedBy = valueOf(entries, 'Install', 'WantedBy');
    if (!wantedBy) add(`[Install] WantedBy is missing, so nothing starts this unit at boot; ${UNIT_MESSAGE}`);
  }
  return findings;
}

// A recorder runs once and exits. It must not be able to loop on its own, and it must
// still cap itself, so a broken recorder cannot become the next unnoticed crash loop.
function checkRecorder(entries: UnitEntry[], add: (message: string) => void): void {
  const type = valueOf(entries, 'Service', 'Type');
  if (type !== 'oneshot') add(`[Service] Type is ${type ?? 'missing'}; a failure recorder runs once and exits, so it is Type=oneshot`);
  const restarts = valueOf(entries, 'Service', 'Restart');
  if (restarts && restarts !== 'no') add(`[Service] Restart is ${restarts}; a failure recorder runs once and exits, so it does not restart`);
  const execStart = valueOf(entries, 'Service', 'ExecStart');
  if (!execStart) add('[Service] ExecStart is missing, so the recorder records nothing');
  const memoryMax = valueOf(entries, 'Service', 'MemoryMax');
  if (!memoryMax) add('[Service] MemoryMax is missing, so a broken recorder is unbounded');
}

export function checkUnits(root = process.cwd()): Finding[] {
  const directory = join(root, UNITS_DIRECTORY);
  const findings: Finding[] = [];
  for (const required of [...REQUIRED_UNITS, RECORDER_UNIT]) {
    if (!existsSync(join(root, UNITS_DIRECTORY, required))) {
      findings.push({
        path: `${UNITS_DIRECTORY}/${required}`,
        message: required === RECORDER_UNIT ? 'the failure recorder is missing, so a crash loop is silent again' : `the server unit is missing; ${UNIT_MESSAGE}`,
      });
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
  console.log('Every server unit restarts itself, never gives up, carries a memory cap, and writes down a failure.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
