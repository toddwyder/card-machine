// Break-glass: a way for a person to reach root that no agent can use.
//
// Lockdown left ubuntu one sudoers rule, for card-machine-host, and nothing else. That closes the hole
// every agent could walk through, and it also leaves Todd no way to repair the box from a login when the
// deploy itself is what broke. This adds the one grant a person needs: `ubuntu ALL=(ALL:ALL) ALL`, with
// the password asked every time (`timestamp_timeout=0`), so `sudo -n` still fails for every process
// running as ubuntu and `sudo -S` works only for whoever holds the password.
//
// The grant lives in its own file, apart from card-machine's: removing or replacing card-machine leaves it
// standing. The deploy installs it once, when it is missing, and never touches it again.
//
// The password arrives as a crypt hash in ubuntu's home, written there by the one command that hashed it.
// The deploy reads it once, only while ubuntu has no password, and only while sshd refuses password logins,
// so the password opens sudo and nothing on the network. Once it is set the file is never read again, and
// rotating it is `passwd` as ubuntu, which asks for the current one.
//
// Best effort, like the Executors and the proxy: what happened is in the report, a failure never fails the
// deploy, and nothing here writes to stdout, which the deploy job parses as the report.

import { spawnSync } from 'node:child_process';
import { chmodSync, chownSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';

const OPERATOR = 'ubuntu';
const OPERATOR_UID = 1000;
// sudo reads /etc/sudoers.d in lexical order and the last matching rule wins, so this name has to sort
// before card-machine-host: there its NOPASSWD rule for the deploy verbs is read after this ALL and still
// applies. A name sorting after it would put a password in front of every deploy.
export const SUDOERS_FILE = '/etc/sudoers.d/40-break-glass';
// sudo skips any file in sudoers.d whose name holds a dot, so a half-written temp file is never policy.
const SUDOERS_TEMP = `${SUDOERS_FILE}.new`;
export const SUDOERS_TEXT = `# Break-glass: ubuntu reaches root only with Todd's password, asked every time.
# Installed once by card-machine-host deploy (scripts/server/break-glass.ts), which never rewrites it.
Defaults:${OPERATOR} timestamp_timeout=0
${OPERATOR} ALL=(ALL:ALL) ALL
`;
export const HASH_FILE = '/home/ubuntu/.config/break-glass/ubuntu-password.hash';
// sshd is asked globally and for two connections, one local and one from a documentation address, so a
// Match block for either cannot turn password logins back on for ubuntu.
const SSHD_CONTEXTS: string[][] = [[], ['-C', 'user=ubuntu,host=localhost,addr=127.0.0.1'], ['-C', 'user=ubuntu,host=x,addr=203.0.113.1']];

const VISUDO = '/usr/sbin/visudo';
const PASSWD = '/usr/bin/passwd';
const CHPASSWD = '/usr/sbin/chpasswd';
const SSHD = '/usr/sbin/sshd';
const SUDO = '/usr/bin/sudo';
const HASH_LIMIT = 512;

type Outcome = { ok: boolean; stdout: string };

export type HashFile = { kind: 'missing' } | { kind: 'symlink' } | { kind: 'other' } | { kind: 'file'; uid: number; mode: number; text: string };

/** Everything break-glass touches on the box. Tests pass their own. */
export interface Box {
  run(file: string, args: string[], input?: string): Outcome;
  /** True when anything at all is at the path, a dangling link included. */
  exists(path: string): boolean;
  /** The hash file, opened without following a link and read only up to HASH_LIMIT bytes. */
  readHashFile(path: string): HashFile;
  /** Writes a root:root 0440 file. */
  writeRootFile(path: string, text: string): void;
  rename(from: string, to: string): void;
  remove(path: string): void;
}

export interface BreakGlassReport {
  sudoers: { status: 'installed' | 'present' | 'failed'; reason: string };
  password: { status: 'set' | 'present' | 'waiting' | 'failed'; reason: string };
  /** Anything in ubuntu's effective grant that is neither a card-machine-host verb nor break-glass. */
  findings: string[];
}

const readHashFile = (path: string): HashFile => {
  let link;
  try {
    link = lstatSync(path);
  } catch {
    return { kind: 'missing' };
  }
  if (link.isSymbolicLink()) return { kind: 'symlink' };
  if (!link.isFile()) return { kind: 'other' };
  // O_NOFOLLOW and the inode check close the gap between the lstat above and the read: a link or another
  // file swapped in meanwhile is refused instead of read. O_NONBLOCK keeps a FIFO from hanging the deploy.
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { kind: 'other' };
  }
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.ino !== link.ino || opened.dev !== link.dev) return { kind: 'other' };
    const buffer = Buffer.alloc(HASH_LIMIT + 1);
    const length = readSync(descriptor, buffer, 0, buffer.length, 0);
    return { kind: 'file', uid: opened.uid, mode: opened.mode & 0o7777, text: buffer.subarray(0, length).toString('utf8') };
  } finally {
    closeSync(descriptor);
  }
};

export const hostBox: Box = {
  run: (file, args, input) => {
    const result = spawnSync(file, args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 60_000 });
    return { ok: result.status === 0, stdout: result.stdout ?? '' };
  },
  exists: path => {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  },
  readHashFile,
  writeRootFile: (path, text) => {
    writeFileSync(path, text, { mode: 0o440 });
    chownSync(path, 0, 0);
    chmodSync(path, 0o440);
  },
  rename: renameSync,
  remove: path => rmSync(path, { force: true }),
};

const failure = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';

const installSudoers = (box: Box): BreakGlassReport['sudoers'] => {
  if (box.exists(SUDOERS_FILE)) return { status: 'present', reason: '' };
  if (!box.run(VISUDO, ['-c']).ok) return { status: 'failed', reason: 'the sudoers policy was already invalid, so nothing was added' };
  box.writeRootFile(SUDOERS_TEMP, SUDOERS_TEXT);
  if (!box.run(VISUDO, ['-cf', SUDOERS_TEMP]).ok) {
    box.remove(SUDOERS_TEMP);
    return { status: 'failed', reason: `visudo refused ${SUDOERS_TEMP}` };
  }
  box.rename(SUDOERS_TEMP, SUDOERS_FILE);
  if (!box.run(VISUDO, ['-c']).ok) {
    box.remove(SUDOERS_FILE);
    return { status: 'failed', reason: `the whole policy failed visudo -c with ${SUDOERS_FILE}, so that file was removed` };
  }
  return { status: 'installed', reason: '' };
};

const CRYPT_ALPHABET = new Set('./0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz');
const inAlphabet = (text: string, min: number, max: number): boolean => text.length >= min && text.length <= max && [...text].every(char => CRYPT_ALPHABET.has(char));
const isRounds = (field: string): boolean => {
  const digits = field.slice('rounds='.length);
  return field.startsWith('rounds=') && digits.length > 0 && [...digits].every(char => char >= '0' && char <= '9');
};

/** True for one SHA-512 ($6$) or yescrypt ($y$) crypt hash and nothing else. */
const isCryptHash = (hash: string): boolean => {
  const fields = hash.split('$');
  if (fields[0] !== '') return false;
  const rest = fields.slice(2);
  if (fields[1] === '6') {
    if (rest.length === 3 && !isRounds(rest.shift() ?? '')) return false;
    return rest.length === 2 && inAlphabet(rest[0] ?? '', 1, 16) && inAlphabet(rest[1] ?? '', 86, 86);
  }
  if (fields[1] === 'y') return rest.length === 3 && inAlphabet(rest[0] ?? '', 1, 64) && inAlphabet(rest[1] ?? '', 1, 64) && inAlphabet(rest[2] ?? '', 43, 43);
  return false;
};

/** The one hash the file holds, with at most a trailing newline, or null. */
const hashOf = (text: string): string | null => {
  const line = text.endsWith('\n') ? text.slice(0, -1) : text;
  return isCryptHash(line) ? line : null;
};

const passwordState = (box: Box): string | null => {
  const answer = box.run(PASSWD, ['-S', OPERATOR]);
  return answer.ok ? (answer.stdout.trim().split(' ').filter(Boolean)[1] ?? null) : null;
};

/** True when `sshd -T` output turns off both password and keyboard-interactive logins. */
const sshdRefusesPasswords = (config: string): boolean => {
  const settings = new Map<string, string>();
  for (const line of config.split('\n')) {
    const [key, value] = line.trim().split(' ');
    if (key !== undefined && value !== undefined) settings.set(key.toLowerCase(), value.toLowerCase());
  }
  return settings.get('passwordauthentication') === 'no' && settings.get('kbdinteractiveauthentication') === 'no';
};

const waiting = (reason: string): BreakGlassReport['password'] => ({ status: 'waiting', reason });

const setPassword = (box: Box): BreakGlassReport['password'] => {
  const state = passwordState(box);
  if (state === 'P') return { status: 'present', reason: '' };
  if (state !== 'L' && state !== 'NP') return { status: 'failed', reason: `passwd -S ${OPERATOR} answered ${state ?? 'nothing'}` };

  const file = box.readHashFile(HASH_FILE);
  if (file.kind === 'missing') return waiting(`no hash at ${HASH_FILE}`);
  if (file.kind === 'symlink') return waiting(`${HASH_FILE} is a symlink`);
  if (file.kind === 'other') return waiting(`${HASH_FILE} is not a regular file`);
  if (file.uid !== OPERATOR_UID) return waiting(`${HASH_FILE} is owned by uid ${file.uid}, not ${OPERATOR_UID}`);
  if (file.mode !== 0o600) return waiting(`${HASH_FILE} has mode ${file.mode.toString(8).padStart(4, '0')}, not 0600`);
  const hash = hashOf(file.text);
  if (hash === null) return waiting(`${HASH_FILE} does not hold one $6$ or $y$ crypt hash on one line`);

  for (const context of SSHD_CONTEXTS) {
    const shown = context.length === 0 ? 'sshd -T' : `sshd -T ${context.join(' ')}`;
    const config = box.run(SSHD, ['-T', ...context]);
    if (!config.ok) return waiting(`${shown} did not answer`);
    if (!sshdRefusesPasswords(config.stdout)) return waiting(`${shown} allows password or keyboard-interactive logins`);
  }

  // On stdin, never in argv, where any account on the box could read it in /proc while chpasswd runs.
  if (!box.run(CHPASSWD, ['-e'], `${OPERATOR}:${hash}\n`).ok) return { status: 'failed', reason: 'chpasswd -e refused the hash' };
  const after = passwordState(box);
  if (after !== 'P') return { status: 'failed', reason: `passwd -S ${OPERATOR} answers ${after ?? 'nothing'} after the hash was set` };
  return { status: 'set', reason: '' };
};

/** One command in ubuntu's effective grant: who it runs as, its tags, and the command. */
export type Grant = { source: string; runAs: string; options: string[]; command: string };

/**
 * The grants in `sudo -ll` output. The long format puts one command on each tab-indented line under
 * its entry, where the short one wraps them and carries a tag across a comma to the next command.
 */
export const grantsOf = (listing: string): Grant[] => {
  const grants: Grant[] = [];
  let entry = { source: '', users: '', groups: '', options: [] as string[] };
  let listingCommands = false;
  for (const line of listing.split('\n')) {
    if (line.includes(' may run the following commands')) listingCommands = true;
    if (!listingCommands) continue;
    const text = line.trim();
    const field = (name: string): string | null => (text.startsWith(`${name}:`) ? text.slice(name.length + 1).trim() : null);
    const source = field('Sudoers entry');
    if (source !== null) {
      entry = { source, users: '', groups: '', options: [] };
      continue;
    }
    entry.users = field('RunAsUsers') ?? entry.users;
    entry.groups = field('RunAsGroups') ?? entry.groups;
    const options = field('Options');
    if (options !== null) entry.options = options.split(',').map(option => option.trim());
    if (!line.startsWith('\t') || text === '') continue;
    const runAs = entry.groups === '' ? entry.users : `${entry.users} : ${entry.groups}`;
    grants.push({ source: entry.source || 'sudoers', runAs, options: entry.options, command: text });
  }
  return grants;
};

const passwordless = (grant: Grant): boolean => grant.options.includes('!authenticate');
/** Root for any command without a password: what cloud-init's NOPASSWD: ALL gave ubuntu. */
export const isBlanketGrant = (grant: Grant): boolean => passwordless(grant) && grant.command === 'ALL';
const isHostVerb = (grant: Grant, host: HostTool): boolean =>
  grant.runAs === 'root' && grant.options.length === 1 && passwordless(grant) && host.sudoCommands.includes(grant.command);
const isBreakGlass = (grant: Grant): boolean => grant.runAs === 'ALL : ALL' && !passwordless(grant) && grant.command === 'ALL';
const describeGrant = (grant: Grant): string => [`${grant.source}:`, `(${grant.runAs})`, grant.options.join(', '), grant.command].filter(Boolean).join(' ');

const grantFindings = (box: Box, host: HostTool): string[] => {
  const findings: string[] = [];
  if (box.run(host.runuser, ['-u', OPERATOR, '--', SUDO, '-n', 'true']).ok) findings.push(`${OPERATOR} runs sudo -n true without a password`);
  const listing = box.run(SUDO, ['-ll', '-U', OPERATOR]);
  if (!listing.ok) return [...findings, `sudo -ll -U ${OPERATOR} did not answer`];
  const unexpected = grantsOf(listing.stdout).filter(grant => !isHostVerb(grant, host) && !isBreakGlass(grant));
  return [...findings, ...unexpected.map(describeGrant)];
};

// From host.ts, which loads this file with import() while its own top level still awaits main(). A
// static import of host.ts here would wait on that await for ever, and node exits 13 mid-deploy.
export interface HostTool {
  /** Every command ubuntu's card-machine-host sudoers rule names. */
  sudoCommands: string[];
  runuser: string;
}

export const provisionBreakGlass = (host: HostTool, box: Box = hostBox): BreakGlassReport => {
  const report: BreakGlassReport = { sudoers: { status: 'failed', reason: '' }, password: { status: 'failed', reason: '' }, findings: [] };
  try {
    report.sudoers = installSudoers(box);
  } catch (error) {
    report.sudoers = { status: 'failed', reason: failure(error) };
  }
  try {
    report.password = setPassword(box);
  } catch (error) {
    report.password = { status: 'failed', reason: failure(error) };
  }
  try {
    report.findings = grantFindings(box, host);
  } catch (error) {
    report.findings = [`could not read ${OPERATOR}'s grant: ${failure(error)}`];
  }
  return report;
};
