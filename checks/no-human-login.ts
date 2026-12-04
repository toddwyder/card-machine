// Server users run cards. A GitHub login sitting in someone's home would let a card push,
// approve or merge as that person, which is the one thing the rebuild exists to stop
// (Todd's decision, 4 Dec: his login is off the server and stays off). This check reads
// the homes on this box and names any login or token it finds.
//
// It runs in the server Doctor rather than CI: the box's homes are not in the checkout,
// so a CI run would either see nothing or fail on the runner user it never controls.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const NO_HUMAN_LOGIN_MESSAGE =
  'no server user may hold a GitHub login: a login on the box would let a card act as its operator';

// Files `gh` and git write a login into.
export const LOGIN_FILES = ['.config/gh/hosts.yml', '.git-credentials', '.netrc'];

// The prefixes GitHub gives its tokens. A prefix is enough to name the file; the check
// never prints the token itself.
export const TOKEN_PREFIXES = ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'];

// Shell and git init files, where a token would sit to be picked up by a command.
export const SCANNED_FILES = [
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.gitconfig',
  '.config/gh/config.yml',
  '.env',
];

export interface Finding {
  path: string;
  message: string;
}

// Every home directory the box has a person behind. `/root` is not under `/home`.
export function hostHomes(): string[] {
  const homes: string[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync('/home');
  } catch {
    entries = [];
  }
  for (const entry of entries.sort()) {
    const home = join('/home', entry);
    if (isDirectory(home)) homes.push(home);
  }
  if (isDirectory('/root')) homes.push('/root');
  return homes;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// The first token prefix in a line, if any. Read by looking for each known prefix rather
// than by matching a pattern.
function tokenPrefix(line: string): string | null {
  for (const prefix of TOKEN_PREFIXES) {
    if (line.includes(prefix)) return prefix;
  }
  return null;
}

// Pure over the directories it is handed, so a test can point it at a fixture.
export function checkNoHumanLogin(homes: string[] = hostHomes()): Finding[] {
  const findings: Finding[] = [];
  for (const home of homes) {
    for (const file of LOGIN_FILES) {
      const path = join(home, file);
      if (existsSync(path)) {
        findings.push({ path, message: `${NO_HUMAN_LOGIN_MESSAGE}: ${file} stores a login` });
      }
    }
    for (const file of SCANNED_FILES) {
      const path = join(home, file);
      if (!existsSync(path)) continue;
      let text: string;
      try {
        text = readFileSync(path, 'utf8');
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        const prefix = tokenPrefix(line);
        if (!prefix) continue;
        findings.push({ path, message: `${NO_HUMAN_LOGIN_MESSAGE}: ${file} holds a ${prefix} token` });
        break;
      }
    }
  }
  return findings;
}

function main(): void {
  const findings = checkNoHumanLogin();
  if (findings.length === 0) {
    console.log('No server user holds a GitHub login or a GitHub token.');
    return;
  }
  for (const finding of findings) console.error(`${finding.path}: ${finding.message}`);
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
