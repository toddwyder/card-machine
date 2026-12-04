// Server users run cards. A GitHub login sitting in someone's home would let a card push,
// approve or merge as that person, which is the one thing the rebuild exists to stop
// (Todd's decision, 4 Dec: his login is off the server and stays off). This check reads
// the homes on this box and names any login or token it finds.
//
// It runs in the server Doctor rather than CI: the box's homes are not in the checkout,
// so a CI run would either see nothing or fail on the runner user it never controls.
import { spawnSync } from 'node:child_process';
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
  '.bash_login',
  '.zshrc',
  '.gitconfig',
  '.env',
  '.envrc',
  '.config/gh/config.yml',
];

// Session and environment directories: every *.conf in them is sourced.
export const SCANNED_DIRECTORIES = ['.config/environment.d'];

// Variables the GitHub CLI and Actions read a login out of.
export const TOKEN_VARIABLES = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN'];

// A credential helper that writes the password to a file, or asks `gh` for it.
export const CREDENTIAL_HELPERS = ['gh', 'store'];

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

// `GH_TOKEN=…` or `export GITHUB_TOKEN=…`: a login handed to every command in the session.
function assignedToken(line: string): string | null {
  let text = line.trim();
  if (text.startsWith('export ')) text = text.slice('export '.length).trim();
  for (const name of TOKEN_VARIABLES) {
    if (!text.startsWith(name)) continue;
    const rest = text.slice(name.length).trim();
    if (rest.startsWith('=') && rest.slice(1).trim().length > 0) return name;
  }
  return null;
}

// `helper = store` keeps the password in the home; `helper = gh` asks the CLI for it.
function credentialHelper(line: string): string | null {
  const text = line.trim();
  if (!text.startsWith('helper') && !text.startsWith('credential.helper')) return null;
  for (const helper of CREDENTIAL_HELPERS) {
    if (text.includes(helper)) return helper;
  }
  return null;
}

// The files to read in one home: the fixed list, plus every *.conf under the environment dirs.
function scannedFiles(home: string): string[] {
  const files = SCANNED_FILES.map(file => join(home, file));
  for (const directory of SCANNED_DIRECTORIES) {
    const path = join(home, directory);
    let entries: string[] = [];
    try {
      entries = readdirSync(path);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.endsWith('.conf')) files.push(join(path, entry));
    }
  }
  return files.filter(path => existsSync(path));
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
    for (const path of scannedFiles(home)) {
      let text: string;
      try {
        text = readFileSync(path, 'utf8');
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        const prefix = tokenPrefix(line);
        if (prefix) {
          findings.push({ path, message: `${NO_HUMAN_LOGIN_MESSAGE}: ${path} holds a ${prefix} token` });
          break;
        }
        const variable = assignedToken(line);
        if (variable) {
          findings.push({ path, message: `${NO_HUMAN_LOGIN_MESSAGE}: ${path} hands ${variable} to every command` });
          break;
        }
        const helper = credentialHelper(line);
        if (helper) {
          findings.push({
            path,
            message: `${NO_HUMAN_LOGIN_MESSAGE}: ${path} keeps git's password through the ${helper} helper`,
          });
          break;
        }
      }
    }
  }
  return findings;
}

// /root is not readable by the person running the Doctor, so the check re-enters itself through
// sudo when it can and reads every home as root. It prints file names and token prefixes only.
function reEnterAsRoot(): number | null {
  if (process.getuid?.() === 0 || process.argv.includes('--rooted')) return null;
  const result = spawnSync('sudo', ['-n', process.execPath, fileURLToPath(import.meta.url), '--rooted'], {
    stdio: 'inherit',
  });
  if (result.status === 0 || result.status === 1) return result.status;
  console.error('/root needs sudo to read; the homes under /home were checked without it.');
  return null;
}

function main(): void {
  const escalated = reEnterAsRoot();
  if (escalated !== null) {
    process.exitCode = escalated;
    return;
  }
  const findings = checkNoHumanLogin();
  if (findings.length === 0) {
    console.log('No server user holds a GitHub login or a GitHub token.');
    return;
  }
  for (const finding of findings) console.error(`${finding.path}: ${finding.message}`);
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
