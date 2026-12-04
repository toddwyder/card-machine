// Give each part of the machine its own Unix user, and keep the keys in the one account
// that serves them (PLAN 5 server-provisioning; DESIGN "Touch only your own").
//
// Run it as ubuntu from a checkout: node scripts/server/provision-host.ts (or pnpm run server:provision)
// It is idempotent: every step either finds what it needs or makes it.
//
// What it does NOT put on the box: a GitHub login. Nothing here signs in; the machine posts with
// its two GitHub Apps and reads Linear with an API key, and `checks/no-human-login.ts` fails if a
// person's login appears in any home. That is checked again at the end.

import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY = resolve(import.meta.dirname, '..', '..');
const KEYS = process.env.KEYS ?? '/home/ubuntu/.config/julia-agents/keys.json';
const LINEAR_KEY_FILE = process.env.LINEAR_KEY_FILE ?? '/home/ubuntu/.config/julia-agents/linear-api-key';
const HAND_TOKEN_FILE = process.env.HAND_TOKEN_FILE ?? '/home/ubuntu/.config/julia-agents/hand-token';
const MASTRACODE_SETTINGS =
  process.env.MASTRACODE_SETTINGS ?? '/home/ubuntu/.local/share/mastracode/settings.json';
const PROXY_URL = process.env.PROXY_URL ?? 'http://127.0.0.1:4477/v1';
const CREDSTORE = '/etc/credstore.encrypted';
const GITCRAWL_VERSION = 'v0.20.0';
const GITCRAWL_SHA256 = 'f9d0b3fe60e2a5eafb3e43ef8b365b5566208449fed1f3b6e01660f6b36f85c1';
const AGENT_USERS = ['card-root', 'card-owner', 'card-verifier', 'card-janitor'];
const ROLES = ['root', 'owner', 'verifier', 'janitor'];
const SERVICE_USER = 'card-machine';
const AGENT_GROUP = 'card-agents';
const RUN_DIRECTORIES = ['/srv/card-runs', '/srv/card-evidence'];
const DUPLICATE_SKILLS = ['/home/ubuntu/.claude/skills/poteto-mode', '/home/ubuntu/.claude/skills/poteto-help'];

const say = (line: string): void => {
  console.log(line);
};

const pathOf = (command: string): string | null => {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, command);
    if (existsSync(candidate)) return candidate;
  }
  return null;
};

// Runs a command and gives back its output. `quiet` keeps an expected failure off the terminal.
const run = (command: string, args: string[], quiet = false): string => {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: quiet ? 'pipe' : ['ignore', 'pipe', 'inherit'],
    env: process.env,
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited ${String(result.status)}`);
  }
  return result.stdout ?? '';
};

const succeeds = (command: string, args: string[]): boolean =>
  spawnSync(command, args, { stdio: 'ignore' }).status === 0;

const userExists = (user: string): boolean => succeeds('id', ['-u', user]);

// The four roles plus the service account. card-machine serves the run tools and holds the keys;
// each role gets a shell so the machine can start work inside it, and no sudo of its own.
const createUsers = (): void => {
  if (!userExists(SERVICE_USER)) {
    run('sudo', ['useradd', '--create-home', '--shell', '/bin/bash', '--comment', 'card machine service, holds the keys', SERVICE_USER]);
  }
  if (!succeeds('getent', ['group', AGENT_GROUP])) run('sudo', ['groupadd', AGENT_GROUP]);
  for (const user of AGENT_USERS) {
    if (!userExists(user)) {
      run('sudo', ['useradd', '--create-home', '--shell', '/bin/bash', '--comment', `card machine role ${user}`, user]);
    }
    run('sudo', ['usermod', '-aG', AGENT_GROUP, user]);
  }
  say(`users: ${SERVICE_USER} and ${AGENT_USERS.join(' ')} exist; the agents share group ${AGENT_GROUP}`);
};

// One rule. card-machine may start transient units as any role and stop units whose names begin
// card-, and nothing else as anyone. No role may use sudo at all.
const installSudoers = (temporary: string): void => {
  const lines = ['# The card machine starts and stops run units. Written by scripts/server/provision-host.ts.'];
  for (const role of ROLES) {
    lines.push(`card-machine ALL=(root) NOPASSWD: /usr/bin/systemd-run --uid=card-${role} --unit=card-* *`);
  }
  lines.push('card-machine ALL=(root) NOPASSWD: /usr/bin/systemctl stop card-*');
  const file = join(temporary, 'card-machine');
  writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
  run('sudo', ['visudo', '-cf', file], true);
  run('sudo', ['install', '-m', '0440', '-o', 'root', '-g', 'root', file, '/etc/sudoers.d/card-machine']);
  say('/etc/sudoers.d/card-machine lets card-machine start card-* units as each role and stop card-* units');
};

// Run output and evidence live in two places with one owner. card-janitor may create and delete
// inside them and nowhere else; the roles get traverse only, so one run cannot read another run's
// directory.
const createRunDirectories = (): void => {
  for (const directory of RUN_DIRECTORIES) {
    run('sudo', ['install', '-d', '-m', '0750', '-o', SERVICE_USER, '-g', SERVICE_USER, directory]);
    run('sudo', ['setfacl', '-m', 'u:card-janitor:rwx', '-m', 'd:u:card-janitor:rwx', directory]);
    run('sudo', ['setfacl', '-m', `g:${AGENT_GROUP}:--x`, directory]);
  }
  say(`${RUN_DIRECTORIES.join(' and ')}: ${SERVICE_USER} owns them, card-janitor may write inside, agents may pass through`);
};

// The service reads the checkout as every other user reads it; it needs traverse on the private
// home that holds it.
const grantCheckoutTraverse = (): void => {
  const entries = [SERVICE_USER, ...AGENT_USERS.map(user => `u:${user}:x`)];
  run('sudo', ['setfacl', '-m', entries.map(entry => (entry.startsWith('u:') ? entry : `u:${entry}:x`)).join(','), '/home/ubuntu']);
  say(`${SERVICE_USER} and every agent user may pass through /home/ubuntu to reach the checkout and the shared skills, without listing it`);
};

// Passing through the operator's home makes a world-readable file there reachable, and Mastra's own
// storage keeps copies of every settings value it has held, the Command Code key included. Closing the
// directory keeps them out of reach; files inside stay as they are, for the operator alone.
const closeOperatorStorage = (): void => {
  for (const directory of [
    '/home/ubuntu/.local/share/mastracode',
    '/home/ubuntu/.commandcode',
    '/home/ubuntu/.config/julia-agents',
  ]) {
    if (!existsSync(directory)) continue;
    run('sudo', ['chmod', '0700', directory]);
  }
  say('closed the operator storage directories to everyone but ubuntu');
};

const installBun = (): void => {
  const bun = pathOf('bun');
  if (!bun) throw new Error('bun is not installed for ubuntu; install it first (curl -fsSL https://bun.sh/install | bash)');
  run('sudo', ['install', '-m', '0755', bun, '/usr/local/bin/bun']);
  say(`bun: ${run('/usr/local/bin/bun', ['--version']).trim()} at /usr/local/bin/bun`);
};

const installSqlite = (): void => {
  if (pathOf('sqlite3')) {
    say(`sqlite3: ${run('sqlite3', ['--version']).trim()} already installed`);
    return;
  }
  run('sudo', ['env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get', 'install', '-y', 'sqlite3']);
  say(`sqlite3: ${run('sqlite3', ['--version']).trim()} installed`);
};

// The GitHub signal provider runs `gitcrawl sync` and reads its SQLite database, so the release
// archive goes in whole and its digest is checked against the one in this file.
const installGitcrawl = (temporary: string): void => {
  if (pathOf('gitcrawl')) {
    say(`gitcrawl: ${run('gitcrawl', ['--version']).trim()} already installed`);
    return;
  }
  const archive = `gitcrawl_${GITCRAWL_VERSION.slice(1)}_linux_amd64.tar.gz`;
  const url = `https://github.com/openclaw/gitcrawl/releases/download/${GITCRAWL_VERSION}/${archive}`;
  const downloaded = join(temporary, archive);
  run('curl', ['-fsSL', '-o', downloaded, url]);
  const actual = (run('sha256sum', [downloaded]).split(' ')[0] ?? '').trim();
  if (actual !== GITCRAWL_SHA256) {
    throw new Error(`${url} has sha256 ${actual}, expected ${GITCRAWL_SHA256}; nothing installed`);
  }
  run('tar', ['xzf', downloaded, '-C', temporary, './gitcrawl']);
  run('sudo', ['install', '-m', '0755', join(temporary, 'gitcrawl'), '/usr/local/bin/gitcrawl']);
  say(`gitcrawl: ${run('/usr/local/bin/gitcrawl', ['--version']).trim()} at /usr/local/bin/gitcrawl (sha256 verified)`);
};

// systemd hands the plaintext to card-machine-mastra.service only, in /run/credentials, readable
// by card-machine alone. The ciphertext sits in /etc/credstore.encrypted and decrypts with the
// host key as root. The embedded name is the credential's ID, which is also what the unit's
// LoadCredentialEncrypted= names it; systemd refuses a mismatch.
const writeCredential = (name: string, plain: string): void => {
  const id = `${SERVICE_USER}.${name}`;
  run('sudo', ['install', '-d', '-m', '0700', '-o', 'root', '-g', 'root', CREDSTORE]);
  run('sudo', ['systemd-creds', 'encrypt', `--name=${name}`, '--with-key=host', plain, `${CREDSTORE}/${id}.cred`], true);
  run('sudo', ['chmod', '0600', `${CREDSTORE}/${id}.cred`]);
  say(`credential: ${id}`);
};

const keyMaterial = (): Record<string, unknown> => JSON.parse(readFileSync(KEYS, 'utf8')) as Record<string, unknown>;

const requiredKey = (keys: Record<string, unknown>, field: string): string => {
  const value = keys[field];
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${field} is missing from ${KEYS}`);
  return value;
};

const writeAppKeys = (temporary: string): void => {
  const keys = keyMaterial();
  for (const [name, field] of [
    ['github-app-key', 'GITHUB_APP_PRIVATE_KEY'],
    ['github-verifier-key', 'GITHUB_VERIFIER_PRIVATE_KEY'],
  ] as const) {
    const file = join(temporary, name);
    writeFileSync(file, `${requiredKey(keys, field)}\n`, { mode: 0o600 });
    writeCredential(name, file);
    rmSync(file, { force: true });
  }
};

// The proxy holds the Command Code key and hands each run unit a token instead, so the key never
// reaches an agent or its settings (PLAN 5a cc-proxy).
const writeCommandCodeKey = (temporary: string): void => {
  const file = join(temporary, 'command-code-key');
  writeFileSync(file, `${requiredKey(keyMaterial(), 'COMMANDCODE_API_KEY')}\n`, { mode: 0o600 });
  writeCredential('command-code-key', file);
  rmSync(file, { force: true });
};

// The operator's own sessions reach models through the same proxy, with a token of their own. It is
// generated once, kept in the operator's home, and encrypted for card-machine-mastra.service to
// hand to the proxy at startup, so it survives a proxy restart.
const writeHandToken = (): void => {
  if (!existsSync(HAND_TOKEN_FILE)) {
    writeFileSync(HAND_TOKEN_FILE, `card-hand-${randomBytes(24).toString('hex')}\n`, { mode: 0o600 });
    say(`hand token: created ${HAND_TOKEN_FILE}`);
  }
  chmodSync(HAND_TOKEN_FILE, 0o600);
  writeCredential('hand-token', HAND_TOKEN_FILE);
};

// The GOAT key leaves this file: `customProviders` points at the loopback proxy and carries the
// hand token instead, so a person's settings file is not a key store (PLAN 5a).
const pointHandSessionsAtTheProxy = (): void => {
  if (!existsSync(MASTRACODE_SETTINGS)) {
    say(`settings: no ${MASTRACODE_SETTINGS}; nothing to repoint`);
    return;
  }
  const token = readFileSync(HAND_TOKEN_FILE, 'utf8').trim();
  const settings = JSON.parse(readFileSync(MASTRACODE_SETTINGS, 'utf8')) as {
    customProviders?: { name?: string; url?: string; apiKey?: string; models?: string[] }[];
  };
  const providers = Array.isArray(settings.customProviders) ? settings.customProviders : [];
  const entry = providers.find(provider => provider.name === 'CommandCode');
  if (!entry) {
    // The entry's model list is the operator's; this script never picks a model.
    say(`settings: no CommandCode entry in ${MASTRACODE_SETTINGS}; nothing to repoint`);
    return;
  }
  entry.url = PROXY_URL;
  entry.apiKey = token;
  const backup = `${MASTRACODE_SETTINGS}.before-proxy`;
  if (!existsSync(backup)) copyFileSync(MASTRACODE_SETTINGS, backup);
  writeFileSync(MASTRACODE_SETTINGS, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  say(`settings: ${MASTRACODE_SETTINGS} now reaches models through ${PROXY_URL} with the hand token`);
};

// A Linear API key is not derived from another secret, so it is a file the operator writes once and
// this script encrypts. Without it the machine cannot move a card, so this is loud.
const writeLinearKey = (): void => {
  if (!existsSync(LINEAR_KEY_FILE)) {
    say(`credential: ${SERVICE_USER}.linear-token NOT written: no key at ${LINEAR_KEY_FILE}.`);
    say('  Create a Linear API key (Linear > Settings > Security & access) and save it there alone,');
    say('  then run this script again. chmod 600 the file.');
    return;
  }
  writeCredential('linear-token', LINEAR_KEY_FILE);
};

// The duplicate that used to shadow the shared skill folder. Removing it is safe because the shared
// copy under /home/ubuntu/home stays; `checks/host-skills.ts` proves no name repeats.
const removeDuplicateSkills = (): void => {
  for (const duplicate of DUPLICATE_SKILLS) {
    if (!existsSync(duplicate)) continue;
    run('sudo', ['rm', '-rf', duplicate]);
    say(`removed duplicate skill ${duplicate}`);
  }
};

const checkNoLogin = (): void => {
  run(process.execPath, [join(REPOSITORY, 'checks/no-human-login.ts')]);
  say('no server user holds a GitHub login or token');
};

const main = (): void => {
  const temporary = mkdtempSync(join(tmpdir(), 'card-provision-'));
  chmodSync(temporary, 0o700);
  try {
    createUsers();
    installSudoers(temporary);
    createRunDirectories();
    grantCheckoutTraverse();
    closeOperatorStorage();
    installBun();
    installSqlite();
    installGitcrawl(temporary);
    writeAppKeys(temporary);
    writeCommandCodeKey(temporary);
    writeHandToken();
    writeLinearKey();
    pointHandSessionsAtTheProxy();
    removeDuplicateSkills();
    checkNoLogin();
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  say('provisioned. Run the units, then pnpm run server:doctor to check the box again.');
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
