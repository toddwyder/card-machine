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

  const limit = valueOf(entries, 'Unit', 'StartLimitIntervalSec');
  if (limit !== '0') add(`[Unit] StartLimitIntervalSec is ${limit ?? 'missing'}; ${UNIT_MESSAGE}`);

  const restart = valueOf(entries, 'Service', 'Restart');
  if (restart !== 'always') add(`[Service] Restart is ${restart ?? 'missing'}; ${UNIT_MESSAGE}`);

  const restartSec = valueOf(entries, 'Service', 'RestartSec');
  if (restartSec !== '5') add(`[Service] RestartSec is ${restartSec ?? 'missing'}; ${UNIT_MESSAGE}`);

  const memoryMax = valueOf(entries, 'Service', 'MemoryMax');
  if (!memoryMax) add(`[Service] MemoryMax is missing; ${UNIT_MESSAGE}`);
  else if (memoryMax === 'infinity') add(`[Service] MemoryMax is infinity, which caps nothing; ${UNIT_MESSAGE}`);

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
  console.log('Every server unit restarts itself, never gives up and carries a memory cap.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
