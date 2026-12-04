// Server users run cards. A GitHub login sitting in someone's home would let a card push,
// approve or merge as that person, which is the one thing the rebuild exists to stop
// (Todd's decision, 4 Dec: his login is off the server and stays off). This check reads
// the homes on this box and names any login or token it finds.
//
// A login a command picks up by itself is found by reading the files that do that: `gh`'s
// hosts file and config, git's credentials, `.netrc`, shell and session files that hand
// `GH_TOKEN` to every command. A token in any other file is found by walking the home, so
// a transcript a person pasted a token into is named too.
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
export const LOGIN_FILES = ['.config/gh/hosts.yml', '.git-credentials', '.netrc', '.config/git/credentials'];

// The prefixes GitHub gives its tokens. A prefix is enough to name the file; the check
// never prints the token itself.
export const TOKEN_PREFIXES = ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'];

// Shell, session and git files, where a token would sit to be picked up by a command.
export const SCANNED_FILES = [
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_aliases',
  '.profile',
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.pam_environment',
  '.gitconfig',
  '.env',
  '.envrc',
  '.config/gh/config.yml',
  '.config/git/config',
  '.claude/settings.json',
];

// Directories whose every `*.conf` or `*.fish` is sourced.
export const SCANNED_DIRECTORIES = ['.config/environment.d'];
export const SCANNED_SHELL_DIRECTORIES = ['.config/fish/conf.d'];

// Variables the GitHub CLI and Actions read a login out of.
export const TOKEN_VARIABLES = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN'];

// A credential helper that writes the password to a file, or asks `gh` for it.
export const CREDENTIAL_HELPERS = ['gh', 'store'];

// Parts of a home that are installed code, not a person's files: dependency trees, package
// caches and third-party plugin clones. Their own documentation and test fixtures spell out
// example tokens, which are not logins.
export const SKIPPED_PATHS = [
  'node_modules',
  '.git',
  '.next',
  '.cache',
  '.bun',
  '.npm',
  '.turbo',
  '.venv',
  'venv',
  'site-packages',
  '.cargo',
  '.rustup',
  '.local/share/pnpm',
  '.local/state/pnpm',
  '.claude/plugins',
  '.vscode-server/extensions',
];

// A token prefix found this deep in a file is still a token in reach, but reading whole
// database files and disk images is not worth the minutes it costs.
export const MAXIMUM_FILE_BYTES = 4_000_000;

export interface Finding {
  path: string;
  message: string;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// Every home the box has an account behind. `/root` is not under `/home`, and a service
// account's home may be anywhere, so the account table is read as well.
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
  let accounts = '';
  try {
    accounts = readFileSync('/etc/passwd', 'utf8');
  } catch {
    accounts = '';
  }
  for (const line of accounts.split('\n')) {
    const fields = line.split(':');
    if (fields.length < 6) continue;
    const home = fields[5]!.trim();
    if (!home.startsWith('/') || home === '/' || home === '/nonexistent') continue;
    if (homes.includes(home) || !isDirectory(home)) continue;
    homes.push(home);
  }
  return homes;
}

// How many letters, digits and underscores follow a prefix in a real token. A line that only
// names a prefix, or writes `ghp_…`, is a piece of prose about tokens, not a token.
export const TOKEN_BODY_LENGTH = 20;

const TOKEN_BODY_CHARACTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_';

function bodyLength(text: string, from: number): number {
  let length = 0;
  while (from + length < text.length && TOKEN_BODY_CHARACTERS.includes(text[from + length]!)) length += 1;
  return length;
}

// The first token in a line, if any. Read by looking for each known prefix rather than by
// matching a pattern, and only counted when a token's body follows it.
function tokenPrefix(line: string): string | null {
  for (const prefix of TOKEN_PREFIXES) {
    let from = 0;
    for (;;) {
      const at = line.indexOf(prefix, from);
      if (at === -1) break;
      from = at + prefix.length;
      if (bodyLength(line, from) >= TOKEN_BODY_LENGTH) return prefix;
    }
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

// The fixed files to read in one home, plus every sourced file under the config directories.
function scannedFiles(home: string): string[] {
  const files = SCANNED_FILES.map(file => join(home, file));
  const groups: Array<[string[], string[]]> = [
    [SCANNED_DIRECTORIES, ['.conf']],
    [SCANNED_SHELL_DIRECTORIES, ['.fish']],
  ];
  for (const [directories, suffixes] of groups) {
    for (const directory of directories) {
      const path = join(home, directory);
      let entries: string[] = [];
      try {
        entries = readdirSync(path);
      } catch {
        continue;
      }
      for (const entry of entries) {
        for (const suffix of suffixes) {
          if (!entry.endsWith(suffix)) continue;
          files.push(join(path, entry));
        }
      }
    }
  }
  return files.filter(path => existsSync(path));
}

function skipped(relative: string): boolean {
  for (const skip of SKIPPED_PATHS) {
    if (relative === skip || relative.startsWith(`${skip}/`)) return true;
    // A skip that names a directory (not a path) applies at any depth.
    if (!skip.includes('/') && relative.split('/').includes(skip)) return true;
  }
  return false;
}

// Every file in a home that a person did not install as code.
function filesInHome(home: string, relative = ''): string[] {
  const directory = relative ? join(home, relative) : home;
  const found: string[] = [];
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (skipped(path)) continue;
    if (entry.isDirectory()) found.push(...filesInHome(home, path));
    else if (entry.isFile()) found.push(join(home, path));
  }
  return found;
}

// A file read as text, or null when it is bigger than a token file ever is, or is a binary
// (databases, images, disk images) whose bytes mean nothing here.
function readTextFile(path: string): string | null {
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    return null;
  }
  if (size > MAXIMUM_FILE_BYTES) return null;
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    return null;
  }
  if (bytes.subarray(0, 4096).includes(0)) return null;
  return bytes.toString('utf8');
}

// Pure over the directories it is handed, so a test can point it at a fixture.
export function checkNoHumanLogin(homes: string[] = hostHomes()): Finding[] {
  const findings: Finding[] = [];
  for (const home of homes) {
    const reported = new Set<string>();
    const report = (path: string, message: string): void => {
      if (reported.has(path)) return;
      reported.add(path);
      findings.push({ path, message });
    };

    for (const file of LOGIN_FILES) {
      const path = join(home, file);
      if (existsSync(path)) report(path, `${NO_HUMAN_LOGIN_MESSAGE}: ${file} stores a login`);
    }

    const linesOf = new Map<string, string[]>();
    const read = (path: string): string[] => {
      const cached = linesOf.get(path);
      if (cached) return cached;
      const text = readTextFile(path);
      const lines = text === null ? [] : text.split('\n');
      linesOf.set(path, lines);
      return lines;
    };

    for (const path of scannedFiles(home)) {
      for (const line of read(path)) {
        const variable = assignedToken(line);
        if (variable) {
          report(path, `${NO_HUMAN_LOGIN_MESSAGE}: ${path} hands ${variable} to every command`);
          break;
        }
        const helper = credentialHelper(line);
        if (helper) {
          report(path, `${NO_HUMAN_LOGIN_MESSAGE}: ${path} keeps git's password through the ${helper} helper`);
          break;
        }
      }
    }

    for (const path of filesInHome(home)) {
      for (const line of read(path)) {
        const prefix = tokenPrefix(line);
        if (!prefix) continue;
        report(path, `${NO_HUMAN_LOGIN_MESSAGE}: ${path} holds a ${prefix} token`);
        break;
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
