// Every file root executes on this box needs the same approval as the trust root.
//
// The deploy is the sanctioned way to reach root: `card-machine-host deploy` runs the merged main
// as root, so a merged commit is a commit root runs. That is the point of the loader (a merge
// reaches root on the next deploy instead of one deploy late), and it is also the hole. A file in
// `scripts/server/` decides what root is asked to do, and until this check existed none of them was
// named in CODEOWNERS: `scripts/server/units/` and `scripts/server/sudoers*` were gated, the code
// that hands those units to systemd and writes those sudoers rules was not.
//
// So the rule is mechanical rather than a list someone remembers to update. Every entry point root
// runs is declared here with the reason it runs as root, and the check then holds three things:
//
//   1. Each declared entry point is covered by CODEOWNERS, so a diff touching it waits for the
//      code owner's approval the way `/machine/verdict.ts` does.
//   2. Everything each entry point imports is covered too. An ungated helper reached from a gated
//      entry point is the same power with a longer path: `provision-host.ts` imports the checks it
//      runs as root, and those can write a home.
//   3. Nothing else on the box is a root entry point it was not told about. A unit directive with a
//      privilege prefix (`+` or `!`) that names a repo file, and every `server:*` script in
//      package.json, must resolve to a declared entry. A new privileged line or a new root script
//      fails CI instead of shipping, which is the failure `checks/units.ts` closed for unit files
//      and this closes for the code those units run.
//
// CI cannot know what the box does with these files, so the declaration is what makes the gap
// visible: adding a file to it is a diff in a code-owner-gated path, and the check refuses a root
// entry nobody approved.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const CODEOWNERS_FILE = 'CODEOWNERS';
export const UNITS_DIRECTORY = 'scripts/server/units';
export const PACKAGE_FILE = 'package.json';

export const CODE_OWNER = '@toddwyder';

export const ROOT_MESSAGE =
  'every file root runs has to be covered by CODEOWNERS and declared in checks/trust-root.ts, so a change to it waits for the code owner';

/** The entry points root runs on the box, and why each one runs as root. */
export const ROOT_ENTRIES: { path: string; why: string }[] = [
  { path: 'scripts/server/loader.ts', why: 'the file the one sudoers rule is allowed to run' },
  { path: 'scripts/server/host.ts', why: 'the payload that loader runs as root: deploy, status, verify' },
  { path: 'scripts/server/install-tool.ts', why: 'the proxy unit runs it as root before every start' },
  { path: 'scripts/server/install-units.ts', why: 'run by hand as root: installs every unit' },
  { path: 'scripts/server/provision-host.ts', why: 'run by hand as root: writes homes, units and credentials' },
  { path: 'scripts/server/lockdown.ts', why: 'run by hand as root, once: removes the blanket sudo grant' },
  { path: 'scripts/server/doctor.ts', why: 'run by hand as root: reads every home on the box' },
  { path: 'scripts/server/secret-zero.ts', why: 'opens sealed envelopes into root-only paths during the deploy' },
  { path: 'scripts/server/executors.ts', why: 'creates accounts and installs units as root during the deploy' },
  { path: 'scripts/server/iron-proxy.ts', why: 'installs the egress proxy, its binary and its CA as root during the deploy' },
  { path: 'scripts/server/break-glass.ts', why: "installs the break-glass sudoers file and sets ubuntu's password as root during the deploy" },
  { path: 'scripts/server/disk-report.ts', why: 'the deploy runs it as root in a confined unit: measures the whole disk and writes the report' },
];

export interface Finding {
  path: string;
  message: string;
}

function splitWords(line: string): string[] {
  const words: string[] = [];
  let current = '';
  for (const char of line) {
    if (char === ' ' || char === '\t') {
      if (current.length > 0) words.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current.length > 0) words.push(current);
  return words;
}

function normalise(path: string): string {
  return path.replaceAll('\\', '/');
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

function withoutLeadingSlash(value: string): string {
  return value.startsWith('/') ? value.slice(1) : value;
}

/** A CODEOWNERS pattern, matched the way GitHub does without any pattern engine. */
export function covers(pattern: string, path: string): boolean {
  const rule = withoutLeadingSlash(normalise(pattern));
  const name = withoutLeadingSlash(normalise(path));
  if (rule.endsWith('/')) {
    const directory = rule.slice(0, -1);
    return name === directory || name.startsWith(`${directory}/`);
  }
  if (rule.endsWith('*')) return name.startsWith(rule.slice(0, -1));
  return name === rule;
}

/** The owners GitHub would act on for `path`: the last matching line, as documented. */
export function ownersOf(codeowners: string, path: string): string[] {
  let owners: string[] = [];
  for (const raw of codeowners.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const words = splitWords(line);
    if (words.length < 1) continue;
    if (!covers(words[0]!, path)) continue;
    owners = words.slice(1);
  }
  return owners;
}

/** Relative module specifiers in a source file, without matching any pattern. */
export function importsOf(source: string): string[] {
  const found: string[] = [];
  for (const imported of ts.preProcessFile(source, true, true).importedFiles) {
    if (!imported.fileName.startsWith('.')) continue;
    found.push(imported.fileName);
  }
  return found;
}

const EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.mjs', '.jsx'];

function resolveImport(root: string, from: string, specifier: string): string | undefined {
  const base = resolve(root, dirname(from), specifier);
  for (const candidate of [base, ...EXTENSIONS.map(extension => `${base}${extension}`)]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    if (candidate.endsWith('.js')) {
      const asSource = candidate.slice(0, -3);
      for (const extension of EXTENSIONS) {
        if (existsSync(`${asSource}${extension}`)) return `${asSource}${extension}`;
      }
    }
  }
  return undefined;
}

/** Every file root reaches from `entry`, following imports. */
export function closureOf(root: string, entry: string): string[] {
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(join(root, file), 'utf8');
    for (const specifier of importsOf(source)) {
      const resolved = resolveImport(root, file, specifier);
      if (!resolved) continue;
      walk(normalise(resolved.slice(root.length + 1)));
    }
  };
  walk(entry);
  return [...seen].sort();
}

const PRIVILEGED_PREFIXES = ['+', '!'];

function privilegePrefix(value: string): string | undefined {
  let index = 0;
  while (index < value.length && '-@:+!'.includes(value[index]!)) {
    if (PRIVILEGED_PREFIXES.includes(value[index]!)) {
      return value.slice(0, index + 1);
    }
    index += 1;
  }
  return undefined;
}

/** The repo file a unit directive names, if it names one under a release or the installed tool. */
export function repoPathOfArgument(argument: string): string | undefined {
  const prefixes = ['/srv/card-machine/current/', '/srv/card-machine/previous/'];
  for (const prefix of prefixes) {
    if (argument.startsWith(prefix)) return argument.slice(prefix.length);
  }
  const installed = '/usr/local/lib/card-machine/';
  if (argument.startsWith(installed)) return `scripts/server/${argument.slice(installed.length)}`;
  return undefined;
}

/** Paths named by privileged Exec directives, which run outside the unit's User. */
export function privilegedPaths(root: string): { path: string; owner: string; directive: string }[] {
  const directory = join(root, UNITS_DIRECTORY);
  if (!existsSync(directory)) return [];
  const found: { path: string; owner: string; directive: string }[] = [];
  for (const file of filesUnder(directory)) {
    const name = normalise(file.slice(root.length + 1));
    if (!name.endsWith('.service') && !name.endsWith('.conf')) continue;
    for (const raw of readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trim();
      if (line.startsWith('#') || line.startsWith(';')) continue;
      const equals = line.indexOf('=');
      if (equals === -1) continue;
      if (!line.slice(0, equals).trim().startsWith('Exec')) continue;
      const value = line.slice(equals + 1).trim();
      const prefix = privilegePrefix(value);
      if (prefix === undefined) continue;
      for (const argument of splitWords(value.slice(prefix.length))) {
        const path = repoPathOfArgument(argument);
        if (path) found.push({ path, owner: name, directive: `${line}` });
      }
    }
  }
  return found;
}

/** The file each `server:*` script runs, which the runbook says to run as root. */
export function serverScriptPaths(root: string): { path: string; owner: string; directive: string }[] {
  const file = join(root, PACKAGE_FILE);
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { scripts?: Record<string, string> };
  const found: { path: string; owner: string; directive: string }[] = [];
  for (const [name, command] of Object.entries(parsed.scripts ?? {})) {
    if (!name.startsWith('server:')) continue;
    for (const word of splitWords(command)) {
      const path = repoPathOfArgument(word) ?? (word.startsWith('scripts/') ? word : undefined);
      if (path) found.push({ path, owner: PACKAGE_FILE, directive: `${name} runs ${word}` });
    }
  }
  return found;
}

export function checkTrustRoot(root = process.cwd()): Finding[] {
  const findings: Finding[] = [];
  const codeownersPath = join(root, CODEOWNERS_FILE);
  if (!existsSync(codeownersPath)) {
    return [{ path: CODEOWNERS_FILE, message: `there is no ${CODEOWNERS_FILE}, so nothing is gated; ${ROOT_MESSAGE}` }];
  }
  const codeowners = readFileSync(codeownersPath, 'utf8');
  const declared = new Set(ROOT_ENTRIES.map(entry => entry.path));

  for (const entry of ROOT_ENTRIES) {
    if (!existsSync(join(root, entry.path))) {
      findings.push({ path: entry.path, message: `a declared root entry point does not exist; ${ROOT_MESSAGE}` });
      continue;
    }
    for (const file of closureOf(root, entry.path)) {
      const owners = ownersOf(codeowners, file);
      if (!owners.includes(CODE_OWNER)) {
        findings.push({
          path: file,
          message: `root reaches this file from ${entry.path} (${entry.why}) and CODEOWNERS does not name ${CODE_OWNER} for it; ${ROOT_MESSAGE}`,
        });
      }
    }
  }

  for (const reference of [...privilegedPaths(root), ...serverScriptPaths(root)]) {
    if (declared.has(reference.path)) continue;
    findings.push({
      path: reference.owner,
      message: `${reference.directive} reaches root through ${reference.path}, which checks/trust-root.ts does not declare as a root entry point; ${ROOT_MESSAGE}`,
    });
  }
  return findings;
}

export const SEAL_MESSAGE =
  "the sealing page's script reads every token typed into it, so every file that serves it, receives from it or could replace it has to be covered by CODEOWNERS and declared in checks/trust-root.ts, so a change to it waits for the code owner";

export const SEAL_ENTRIES: { path: string; why: string }[] = [
  { path: 'dashboard/app/seal/route.ts', why: 'serves the page whose script reads every token typed into it' },
  { path: 'dashboard/app/api/seal/key/route.ts', why: 'serves the key the page seals to' },
  { path: 'dashboard/app/api/seal/route.ts', why: 'writes envelopes into the drop directory root empties' },
  { path: 'dashboard/next.config.mjs', why: 'sets the headers, rewrites and base path of every page, the sealing page included' },
];

export const SEAL_STAND_INS = [
  'dashboard/proxy.ts', 'dashboard/middleware.ts', 'dashboard/public/seal',
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', 'tsconfig.json',
];

export const SEAL_DIRECTORIES = ['dashboard'];

const NOT_SOURCE = ['node_modules', '.next', '.git', 'test-results', 'playwright-report'];

function sourcesUnder(root: string, directory: string): string[] {
  const found: string[] = [];
  const absolute = join(root, directory);
  if (!existsSync(absolute)) return found;
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (NOT_SOURCE.includes(entry.name)) continue;
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) found.push(...sourcesUnder(root, path));
    else if (entry.isFile()) found.push(path);
  }
  return found.sort();
}

export function checkSealDelivery(root = process.cwd()): Finding[] {
  const codeownersPath = join(root, CODEOWNERS_FILE);
  if (!existsSync(codeownersPath)) {
    return [{ path: CODEOWNERS_FILE, message: `there is no ${CODEOWNERS_FILE}, so nothing is gated; ${SEAL_MESSAGE}` }];
  }
  const codeowners = readFileSync(codeownersPath, 'utf8');
  const findings: Finding[] = [];
  const gated = (file: string): boolean => ownersOf(codeowners, file).includes(CODE_OWNER);
  const refuse = (path: string, reason: string): void => {
    if (findings.some(finding => finding.path === path)) return;
    findings.push({ path, message: `${reason} and CODEOWNERS does not name ${CODE_OWNER} for it; ${SEAL_MESSAGE}` });
  };

  for (const entry of SEAL_ENTRIES) {
    if (!existsSync(join(root, entry.path))) {
      findings.push({ path: entry.path, message: `a declared sealing-page file does not exist; ${SEAL_MESSAGE}` });
      continue;
    }
    for (const file of closureOf(root, entry.path)) {
      if (!gated(file)) refuse(file, `the sealing page reaches this file from ${entry.path} (${entry.why})`);
    }
  }
  for (const directory of SEAL_DIRECTORIES) {
    for (const file of sourcesUnder(root, directory)) {
      if (!gated(file)) refuse(file, 'this file is in a sealing-page directory');
    }
  }
  for (const path of SEAL_STAND_INS) {
    if (!gated(path)) refuse(path, 'a file here would stand in front of the sealing page');
  }
  return findings;
}

function main() {
  const findings = [...checkTrustRoot(), ...checkSealDelivery()];
  if (findings.length) {
    for (const finding of findings) console.error(`${finding.path}: ${finding.message}`);
    process.exitCode = 1;
    return;
  }
  console.log('Every file root runs is declared, and every one of them waits for the code owner. The sealing page and its routes wait for the code owner too.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
