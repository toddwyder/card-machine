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
import { HOST_TOOL, PROXY_UNIT as HOST_PROXY_UNIT, SELF_PATH, VIEW_UNIT as HOST_VIEW_UNIT } from './host.ts';

const REPOSITORY = resolve(import.meta.dirname, '..', '..');
const KEYS = process.env.KEYS ?? '/home/ubuntu/.config/julia-agents/keys.json';
const HAND_TOKEN_FILE = process.env.HAND_TOKEN_FILE ?? '/home/ubuntu/.config/julia-agents/hand-token';
const MASTRACODE_SETTINGS =
  process.env.MASTRACODE_SETTINGS ?? '/home/ubuntu/.local/share/mastracode/settings.json';
const PROXY_URL = process.env.PROXY_URL ?? 'http://127.0.0.1:4477/v1';
const CREDSTORE = '/etc/credstore.encrypted';
const GITCRAWL_VERSION = 'v0.20.0';
const GITCRAWL_SHA256 = 'f9d0b3fe60e2a5eafb3e43ef8b365b5566208449fed1f3b6e01660f6b36f85c1';
const AGENT_USERS = ['card-root', 'card-owner', 'card-verifier', 'card-janitor', 'card-seat'];
const SERVICE_USER = 'card-machine';
const AGENT_GROUP = 'card-agents';
// Mission control's own user. It serves a page and nothing else: no keys, no run directories, no
// sudo, and no write access to the release it serves.
const VIEW_USER = 'card-view';
const RELEASE_ROOT = '/srv/card-machine';
const MIRROR_ROOT = '/opt/card-machine/git';
// Named by the tool itself: the deploy installs its own copy there, so the provisoner and the deploy
// must not be able to disagree about where it lives.
const HOST_TOOL_FILE = SELF_PATH;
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

// The five roles plus the service account. card-machine serves the run tools and holds the keys;
// each role gets a shell so the machine can start work inside it, and no sudo of its own. card-seat
// is the text-only seat's own user: it holds the sign-in, which is made once as card-seat and
// never copied, and it may not read the run directories the other roles work in.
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

// Mission control's user. It exists so the page is not the operator's user's process: a unit under
// ubuntu's own user manager can be restarted by anything running as ubuntu, with no privileged step.
export const createViewUser = (): void => {
  if (!userExists(VIEW_USER)) {
    run('sudo', ['useradd', '--create-home', '--shell', '/usr/sbin/nologin', '--comment', 'card machine run view, serves mission control', VIEW_USER]);
  }
  // npm and pnpm resolve their global prefix from the environment; a build run as this user needs
  // the root-installed pnpm reachable and a home it may write to.
  run('sudo', ['install', '-d', '-m', '0755', '-o', VIEW_USER, '-g', VIEW_USER, `/home/${VIEW_USER}/.local/share/pnpm`]);
  say(`${VIEW_USER} exists with no sudo; mission control runs as it from a release it cannot write`);
};

// One rule. card-machine may start, run and stop transient units as any role, and list units whose
// names begin card-, and nothing else as anyone. No role may use sudo at all.
// sudo matches a wildcard against the whole argument string, not one argument, so a rule written
// as `systemctl stop card-*` also allows `systemctl stop card-x sshd.service` — proven on this box
// on 4 Dec. The rule therefore names one wrapper, and the wrapper decides what a unit name may be.
const RUN_WRAPPER = '/usr/local/sbin/card-machine-run';

// The two `case` patterns the wrapper matches a unit name against. They are exported because a
// bracket expression is shell, not TypeScript, and the one that guards `list` was wrong in the
// shipped wrapper: `[!abc…9-*]` ends in a reversed range, so `-`, `*` and `9` all counted as
// refused characters and every real `card-…` name was rejected — `list` could never run. Keeping
// the dash last is what makes it a literal. Tests run these exact strings through a real shell.
export const UNIT_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
export const UNIT_NAME_CASE = `*[!${UNIT_CHARS}-]*`;
// `list` takes a pattern, so a trailing `*` is allowed here and nowhere else.
export const UNIT_PATTERN_CASE = `*[!${UNIT_CHARS}*-]*`;
// Names the machine keeps for itself. A run unit is a transient unit systemd-run makes and collects;
// a live service has a unit file on disk. The wrapper refuses both, so the name check cannot be the
// only thing standing between a run and the proxy or the run view: `card-machine-mastra` passes the
// name check, and on 6 Dec a scene harness ran `systemctl stop card-machine-mastra.service` through
// this wrapper and took the proxy, and the operator's session, down for two and a half hours.
export const RESERVED_NAME_PREFIX = 'card-machine-';
// Every directory systemd loads an installed unit out of. A unit file in one of them means a live
// service, not a run unit, whatever the name looks like. The operator's own unit directory is in
// the list because mission control ran there as a user unit: its file is nowhere under /etc, and a
// name check alone cannot tell it from a transient run unit.
export const UNIT_FILE_DIRECTORIES = [
  '/etc/systemd/system',
  '/run/systemd/system',
  '/usr/local/lib/systemd/system',
  '/lib/systemd/system',
  '/usr/lib/systemd/system',
  '/home/ubuntu/.config/systemd/user',
];

export const WRAPPER = `#!/bin/sh
# Start, run or stop one card run unit. Runs as root, and takes only the shapes below; card-machine
# may run this file and nothing else as root. Written by scripts/server/provision-host.ts.
set -eu
PROGRAM=card-machine-run
usage() {
  echo "usage: $PROGRAM start <root|owner|verifier|janitor|seat> <card-unit> [--home <dir>] -- <command...>" >&2
  echo "       $PROGRAM run <root|owner|verifier|janitor|seat> <card-unit> --max-seconds <n> -- <command...>" >&2
  echo "       $PROGRAM stop <card-unit>" >&2
  echo "       $PROGRAM list <card-pattern>" >&2
  exit 64
}
refuse() {
  echo "$PROGRAM: $1" >&2
  exit 64
}
# A unit this machine may start: card-, then lower-case letters, digits and dashes only.
valid_unit() {
  if [ \${#1} -lt 6 ] || [ \${#1} -gt 60 ]; then return 1; fi
  case "$1" in
    card-*) ;;
    *) return 1 ;;
  esac
  case "$1" in
    ${UNIT_NAME_CASE}) return 1 ;;
  esac
  return 0
}
valid_role() {
  case "$1" in
    root|owner|verifier|janitor|seat) return 0 ;;
    *) return 1 ;;
  esac
}
# A live service is not a run unit, and neither is a name the machine keeps for itself.
#
# The name check above cannot see this: card-machine-mastra is card-, lower case, dashes, and the
# right length, so it passes. On 6 Dec a scene harness ran "stop card-machine-mastra" through this
# wrapper and its exec line reached systemctl, taking the proxy and the operator's session down for
# two and a half hours. A name is not a promise about what it names.
#
# The rule is the shape of the thing, not a list of names: a run unit is transient — systemd-run
# makes it, --collect takes it away, and no file for it exists anywhere systemd reads units. A live
# service necessarily has a unit file on disk. So a name that resolves to a unit file is refused,
# which covers the proxy, the run view, the runner, moneypenny, and whatever is added next.
live_unit() {
  case "$1" in
    ${RESERVED_NAME_PREFIX}*) return 0 ;;
  esac
  for directory in ${UNIT_FILE_DIRECTORIES.join(' ')}; do
    if [ -e "$directory/$1.service" ]; then return 0; fi
  done
  return 1
}
[ $# -ge 2 ] || usage
action=$1
shift
case "$action" in
  start)
    [ $# -ge 4 ] || usage
    role=$1
    shift
    valid_role "$role" || refuse "no such role: $role"
    unit=$1
    shift
    valid_unit "$unit" || refuse "not a card run unit: $unit"
    if live_unit "$unit"; then refuse "that is a live service, not a run unit: $unit"; fi
    home=""
    if [ "\${1:-}" = "--home" ]; then
      [ $# -ge 2 ] || usage
      home=$2
      shift 2
      case "$home" in
        /*) ;;
        *) refuse "the home has to be an absolute path: $home" ;;
      esac
    fi
    [ "\${1:-}" = "--" ] || refuse "the command has to come after --"
    shift
    [ $# -ge 1 ] || refuse "no command"
    if [ -n "$home" ]; then
      exec /usr/bin/systemd-run --quiet --collect --uid="card-$role" \\
        --setenv=HOME="$home" --unit="$unit" -- "$@"
    fi
    exec /usr/bin/systemd-run --quiet --collect --uid="card-$role" --unit="$unit" -- "$@"
    ;;
  run)
    # One turn, run to completion: the caller's stdin reaches the unit and its stdout comes back.
    # --wait --pipe is what makes that a single blocking exchange instead of a poll loop.
    [ $# -ge 5 ] || usage
    role=$1
    shift
    valid_role "$role" || refuse "no such role: $role"
    unit=$1
    shift
    valid_unit "$unit" || refuse "not a card run unit: $unit"
    if live_unit "$unit"; then refuse "that is a live service, not a run unit: $unit"; fi
    [ "\${1:-}" = "--max-seconds" ] || refuse "run needs --max-seconds"
    [ $# -ge 2 ] || usage
    max=$2
    shift 2
    case "$max" in
      *[!0123456789]*) refuse "the seconds have to be a number: $max" ;;
    esac
    [ "$max" -ge 1 ] && [ "$max" -le 3600 ] || refuse "the seconds have to be between 1 and 3600"
    [ "\${1:-}" = "--" ] || refuse "the command has to come after --"
    shift
    [ $# -ge 1 ] || refuse "no command"
    # The turn's own folder is the unit's: systemd makes it, gives it to card-$role, and takes it
    # away when the unit ends, whether the turn finished, failed, or was stopped at its cap. The
    # seat works inside TMPDIR and never removes the folder itself.
    #
    # A turn is capped and fenced: 2G of memory, no way to gain a privilege, and the operator's home
    # mounted read-only so a turn that somehow got a filesystem call could still not write there.
    # The turn's own home stays writable, because the seat's sign-in lives in it and refreshes.
    # PrivateTmp is deliberately NOT set: the isolation probe reads a canary the check leaves in
    # /tmp, and a private /tmp would hide it and make that probe prove nothing.
    exec /usr/bin/systemd-run --quiet --collect --wait --pipe --uid="card-$role" \\
      --property=RuntimeMaxSec="$max" --property=KillMode=control-group \\
      --property=MemoryMax=2G --property=NoNewPrivileges=yes \\
      --property=ReadOnlyPaths=/home/ubuntu \\
      --property=RuntimeDirectory="$unit" --property=RuntimeDirectoryMode=0700 \\
      --setenv=TMPDIR="/run/$unit" --unit="$unit" -- "$@"
    ;;
  stop)
    [ $# -eq 1 ] || refuse "stop takes one unit and nothing else"
    unit=$1
    valid_unit "$unit" || refuse "not a card run unit: $unit"
    if live_unit "$unit"; then refuse "that is a live service, not a run unit: $unit"; fi
    exec /usr/bin/systemctl stop -- "$unit"
    ;;
  list)
    [ $# -eq 1 ] || refuse "list takes one pattern and nothing else"
    pattern=$1
    case "$pattern" in
      card-*) ;;
      *) refuse "not a card pattern: $pattern" ;;
    esac
    case "$pattern" in
      ${UNIT_PATTERN_CASE}) refuse "not a card pattern: $pattern" ;;
    esac
    exec /usr/bin/systemctl list-units --all --no-legend --plain "$pattern"
    ;;
esac
usage
`;

export const installRunWrapper = (temporary: string): void => {
  const file = join(temporary, 'card-machine-run');
  writeFileSync(file, WRAPPER, { mode: 0o755 });
  run('sudo', ['install', '-m', '0755', '-o', 'root', '-g', 'root', file, RUN_WRAPPER]);
  say(`${RUN_WRAPPER}: one wrapper checks the role and the unit name before anything starts or stops`);
};

// The rule that lets the machine run a card at all: card-machine, and nobody else, may invoke the
// wrapper as root. The wrapper is what decides a name is a run unit, so this rule grants the four
// verbs and no discretion over what they act on.
export const installRunSudoers = (temporary: string): void => {
  const file = join(temporary, 'card-machine-run.sudoers');
  writeFileSync(
    file,
    `# Written by scripts/server/provision-host.ts. The machine runs card units through one wrapper.
${SERVICE_USER} ALL=(root) NOPASSWD: ${RUN_WRAPPER} start *, ${RUN_WRAPPER} run *, ${RUN_WRAPPER} stop *, ${RUN_WRAPPER} list *
`,
    { mode: 0o600 },
  );
  run('sudo', ['visudo', '-cf', file], true);
  run('sudo', ['install', '-m', '0440', '-o', 'root', '-g', 'root', file, '/etc/sudoers.d/card-machine']);
  say(`/etc/sudoers.d/card-machine lets ${SERVICE_USER} run ${RUN_WRAPPER} as root, and nothing else`);
};

// Two rules, and between them they are the whole privileged surface of this box.
//
// `ubuntu` held `ALL=(ALL) NOPASSWD: ALL` from /etc/sudoers.d/90-cloud-init-users, which cloud-init
// wrote on first boot. That one line is what makes the incidents of 2, 5 and 6 Dec the same incident:
// anything running as ubuntu — a card, a proof, a scene harness, a workflow step — could stop any
// unit, install any unit file, and bind any port the unit had freed. It is deleted below.
//
// What replaces it is one rule for one file: `ubuntu` may run the host tool, which takes a fixed
// verb, installs units only from the release it published, and restarts only the two live units.
// The tool cannot be given a path, a unit file or a command; it is not a shell.
export const installHostSudoers = (temporary: string): void => {
  const file = join(temporary, 'card-machine-host');
  writeFileSync(
    file,
    `# The deploy job may publish a release and restart the two live units, through one tool.
# Written by scripts/server/provision-host.ts. Nothing else on this box grants root to a person.
ubuntu ALL=(root) NOPASSWD: ${HOST_TOOL} deploy, ${HOST_TOOL} verify, ${HOST_TOOL} restart ${HOST_PROXY_UNIT}, ${HOST_TOOL} restart ${HOST_VIEW_UNIT}, ${HOST_TOOL} status ${HOST_PROXY_UNIT}, ${HOST_TOOL} status ${HOST_VIEW_UNIT}
`,
    { mode: 0o600 },
  );
  run('sudo', ['visudo', '-cf', file], true);
  run('sudo', ['install', '-m', '0440', '-o', 'root', '-g', 'root', file, '/etc/sudoers.d/card-machine-host']);
  say(`/etc/sudoers.d/card-machine-host lets ubuntu run ${HOST_TOOL} and nothing else`);
};

// The blanket grant cloud-init left behind does not belong here. This file must stay re-runnable, and
// deleting ubuntu's root is not a provisioning step that is safe to repeat by accident: it lives in
// scripts/server/lockdown.ts, which asks for --apply and proves the deploy path first.

// The tool itself, and the wrapper file it re-executes with the interpreter that can run it. The
// sudoers rule names a path under /usr/local/sbin, and `node file.ts` would be a second argument to
// sudo, so the installed entry point is a one-line shim into the root-owned copy of the source.
export const installHostTool = (temporary: string, source: string): void => {
  const consumer = join(temporary, 'host.ts');
  copyFileSync(source, consumer);
  const shim = join(temporary, 'card-machine-host');
  writeFileSync(shim, `#!/bin/sh\n# Written by scripts/server/provision-host.ts. Runs the host tool as root and nothing else.\nexec /usr/local/bin/node ${HOST_TOOL_FILE} "$@"\n`, { mode: 0o755 });
  run('sudo', ['install', '-d', '-m', '0755', '-o', 'root', '-g', 'root', '/usr/local/lib/card-machine']);
  run('sudo', ['install', '-m', '0644', '-o', 'root', '-g', 'root', consumer, HOST_TOOL_FILE]);
  run('sudo', ['install', '-m', '0755', '-o', 'root', '-g', 'root', shim, HOST_TOOL]);
  say(`${HOST_TOOL}: publishes a release from origin/main and restarts the two live units; nothing else`);
};

// Root owns the mirror and the release tree, so the code a service runs is not writable by the
// operator, by a card, or by the deploy job.
export const createReleaseTree = (): void => {
  run('sudo', ['install', '-d', '-m', '0755', '-o', 'root', '-g', 'root', MIRROR_ROOT]);
  run('sudo', ['install', '-d', '-m', '0755', '-o', 'root', '-g', 'root', join(MIRROR_ROOT, 'card-machine.git')]);
  run('sudo', ['install', '-d', '-m', '0755', '-o', 'root', '-g', 'root', RELEASE_ROOT]);
  run('sudo', ['install', '-d', '-m', '0755', '-o', 'root', '-g', 'root', join(RELEASE_ROOT, 'releases')]);
  say(`${RELEASE_ROOT}: root owns the releases; a service runs what main published, and nothing else`);
};

// The groups that need to read a release's traverse path, and nothing more.
export const grantReleaseTraverse = (): void => {
  run('sudo', ['setfacl', '-m', `u:${SERVICE_USER}:rx`, '-m', `u:${VIEW_USER}:rx`, '/srv']);
  say(`${SERVICE_USER} and ${VIEW_USER} may pass through /srv to reach ${RELEASE_ROOT}`);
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
// The Antigravity CLI holds the text-only seat. card-seat cannot reach it under ubuntu's home, so
// the binary is installed once, world-executable, and the seat is started as card-seat with its
// own home holding its own sign-in (made once by the operator, never copied between users).
const installAgy = (): void => {
  if (existsSync('/usr/local/bin/agy')) {
    say('agy: already installed at /usr/local/bin/agy');
    return;
  }
  const agy = pathOf('agy') ?? '/home/ubuntu/.local/bin/agy';
  if (!existsSync(agy)) {
    throw new Error('agy is not installed for ubuntu; see docs/agents/server-provisioning.md for where it comes from');
  }
  run('sudo', ['install', '-m', '0755', agy, '/usr/local/bin/agy']);
  say('agy: installed at /usr/local/bin/agy; card-seat signs in to it once, as itself');
};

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
// Linear hands out a bearer token to this app on request: the client id and secret in keys.json are
// enough, so nobody mints a key by hand. The grant lasts 30 days, and running this script again
// mints a fresh one, which is why provisioning is the renewal (PLAN 5 server-provisioning keys).
const LINEAR_TOKEN_ENDPOINT = 'https://api.linear.app/oauth/token';
const LINEAR_SCOPE = 'read write issues:create comments:create';

const accessTokenFrom = (text: string): string => {
  const body = JSON.parse(text) as { access_token?: unknown };
  if (typeof body.access_token !== 'string' || body.access_token.length === 0) {
    throw new Error('Linear answered without an access_token');
  }
  return body.access_token;
};

const mintLinearToken = async (temporary: string): Promise<void> => {
  const keys = keyMaterial();
  const file = join(temporary, 'linear-token');
  const response = await fetch(LINEAR_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: requiredKey(keys, 'LINEAR_CLIENT_ID'),
      client_secret: requiredKey(keys, 'LINEAR_CLIENT_SECRET'),
      scope: LINEAR_SCOPE,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Linear refused to mint a token: ${String(response.status)} ${text}`);
  writeFileSync(file, `${accessTokenFrom(text)}\n`, { mode: 0o600 });
  writeCredential('linear-token', file);
  rmSync(file, { force: true });
  say('linear token: minted from the app in keys.json, good for 30 days; this script renews it');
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

const main = async (): Promise<void> => {
  const temporary = mkdtempSync(join(tmpdir(), 'card-provision-'));
  chmodSync(temporary, 0o700);
  try {
    createUsers();
    createViewUser();
    installRunWrapper(temporary);
    installRunSudoers(temporary);
    // The copy, not the loader, and deliberately: the loader runs the deploy tool out of the release
    // that `current` names, and a box being provisioned has no release yet. This copy publishes the
    // first one, and the proxy unit's repair line puts the loader in its place when that release
    // starts. From then on the installed file follows main instead of lagging it by a deploy.
    installHostTool(temporary, join(REPOSITORY, 'scripts', 'server', 'host.ts'));
    installHostSudoers(temporary);
    createReleaseTree();
    grantReleaseTraverse();
    createRunDirectories();
    grantCheckoutTraverse();
    closeOperatorStorage();
    installBun();
    installSqlite();
    installGitcrawl(temporary);
    installAgy();
    writeAppKeys(temporary);
    writeCommandCodeKey(temporary);
    writeHandToken();
    await mintLinearToken(temporary);
    pointHandSessionsAtTheProxy();
    removeDuplicateSkills();
    checkNoLogin();
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  say('provisioned. Run the units, then pnpm run server:doctor, then pnpm run server:lockdown.');
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
