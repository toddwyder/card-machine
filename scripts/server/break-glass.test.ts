// What these tests reach is every decision break-glass makes as root: whether it writes the sudoers file,
// whether it takes it back, whether it sets a password, and what it reports about ubuntu's grant. The box
// is an in-memory one that answers the commands the way visudo, passwd, sshd and sudo do; the real file
// reads are tested against a scratch directory at the end.
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { HASH_FILE, SUDOERS_FILE, SUDOERS_TEXT, grantsOf, hostBox, isBlanketGrant, provisionBreakGlass, type Box, type HashFile } from './break-glass.ts';
import { HOST_SUDO_COMMANDS, RUNUSER } from './host.ts';

const SHA512 = '$6$abcdefgh$RITeQX/LFz6PKZNYqNfQzzPFuGVqnVUeniAZMfVg0WifQMvuLTBoFhJ36IXuV7xu4LipSRCWQfg/LCkgmK831/';
const YESCRYPT = '$y$j9T$abcdefghijklmnopqrstu.$CNH4jUPZu7XqkUwa4a.SBSXW5VPEbfz5KlFruC0o5m.';
const REFUSES = 'port 22\npasswordauthentication no\nkbdinteractiveauthentication no\n';
const ALLOWS = 'port 22\npasswordauthentication yes\nkbdinteractiveauthentication no\n';

const entry = (source: string, runAs: string[], options: string, commands: string[]): string =>
  [`Sudoers entry: ${source}`, `    RunAsUsers: ${runAs[0]}`, ...(runAs[1] ? [`    RunAsGroups: ${runAs[1]}`] : []), ...(options ? [`    Options: ${options}`] : []), '    Commands:', ...commands.map(command => `\t${command}`), ''].join('\n');
const HOST_ENTRY = entry('/etc/sudoers.d/card-machine-host', ['root'], '!authenticate', HOST_SUDO_COMMANDS);
const HOST = { sudoCommands: HOST_SUDO_COMMANDS, runuser: RUNUSER };
const BREAK_GLASS_ENTRY = entry(SUDOERS_FILE, ['ALL', 'ALL'], '', ['ALL']);
const listing = (...entries: string[]): string =>
  ['Matching Defaults entries for ubuntu on box:', '    env_reset, timestamp_timeout=0', '', 'User ubuntu may run the following commands on box:', '', ...entries].join('\n');

/** What the box saw: every command line, everything written to stdin, and how often the hash file was read. */
interface Seen {
  ran: string[];
  stdin: string[];
  hashReads: number;
  password: string;
}

const machine = ({
  password = 'L',
  hashFile = { kind: 'file', uid: 1000, mode: 0o600, text: `${SHA512}\n` } as HashFile,
  sshd = (_context: string): string => REFUSES,
  policyValid = (_files: Map<string, string>): boolean => true,
  sudoWithoutPassword = false,
  otherGrants = '',
  files = new Map<string, string>(),
} = {}): { box: Box; files: Map<string, string>; seen: Seen } => {
  const seen: Seen = { ran: [], stdin: [], hashReads: 0, password };
  const box: Box = {
    run: (file, args, input) => {
      seen.ran.push([basename(file), ...args].join(' '));
      const answer = (ok: boolean, stdout = '') => ({ ok, stdout });
      switch (basename(file)) {
        case 'visudo':
          return answer(args[0] === '-cf' ? files.get(args[1] ?? '') === SUDOERS_TEXT : policyValid(files));
        case 'passwd':
          return answer(true, `ubuntu ${seen.password} 2026-10-18 0 99999 7 -1\n`);
        case 'chpasswd':
          seen.stdin.push(input ?? '');
          seen.password = 'P';
          return answer(true);
        case 'sshd':
          return answer(true, sshd(args.slice(1).join(' ')));
        case 'runuser':
          return answer(sudoWithoutPassword);
        case 'sudo':
          return answer(true, listing(HOST_ENTRY, ...(files.has(SUDOERS_FILE) ? [BREAK_GLASS_ENTRY] : []), otherGrants));
        default:
          throw new Error(`break-glass ran a command it has no business running: ${file}`);
      }
    },
    exists: path => files.has(path),
    readHashFile: path => {
      assert.equal(path, HASH_FILE);
      seen.hashReads += 1;
      return hashFile;
    },
    writeRootFile: (path, text) => {
      files.set(path, text);
    },
    rename: (from, to) => {
      files.set(to, files.get(from) ?? '');
      files.delete(from);
    },
    remove: path => {
      files.delete(path);
    },
  };
  return { box, files, seen };
};

describe('the break-glass sudoers file', () => {
  it('is installed when missing, checked alone and then with the whole policy', () => {
    const box = machine();
    const report = provisionBreakGlass(HOST, box.box);
    assert.deepEqual(report.sudoers, { status: 'installed', reason: '' });
    assert.equal(box.files.get(SUDOERS_FILE), SUDOERS_TEXT);
    assert.deepEqual([...box.files.keys()], [SUDOERS_FILE]);
    assert.deepEqual(box.seen.ran.filter(command => command.startsWith('visudo')), ['visudo -c', `visudo -cf ${SUDOERS_FILE}.new`, 'visudo -c']);
    assert.ok(SUDOERS_TEXT.includes('Defaults:ubuntu timestamp_timeout=0\nubuntu ALL=(ALL:ALL) ALL\n'));
    assert.deepEqual(report.findings, []);
  });

  it('leaves a file that is already there alone', () => {
    const files = new Map([[SUDOERS_FILE, 'ubuntu ALL=(ALL:ALL) ALL\n']]);
    const box = machine({ files });
    const report = provisionBreakGlass(HOST, box.box);
    assert.deepEqual(report.sudoers, { status: 'present', reason: '' });
    assert.equal(files.get(SUDOERS_FILE), 'ubuntu ALL=(ALL:ALL) ALL\n');
    assert.equal(box.seen.ran.filter(command => command.startsWith('visudo')).length, 0);
  });

  it('removes only its new file when the whole policy fails with it', () => {
    const files = new Map([['/etc/sudoers.d/card-machine-host', 'ubuntu ALL=(root) NOPASSWD: ...\n']]);
    const box = machine({ files, policyValid: current => !current.has(SUDOERS_FILE) });
    const report = provisionBreakGlass(HOST, box.box);
    assert.equal(report.sudoers.status, 'failed');
    assert.ok(report.sudoers.reason.includes('so that file was removed'));
    assert.deepEqual([...files.keys()], ['/etc/sudoers.d/card-machine-host']);
  });

  it('adds nothing to a policy that was already invalid', () => {
    const box = machine({ policyValid: () => false });
    assert.equal(provisionBreakGlass(HOST, box.box).sudoers.status, 'failed');
    assert.equal(box.files.size, 0);
  });

  it('sorts before card-machine-host, so the later NOPASSWD rule still covers the deploy verbs', () => {
    assert.ok(basename(SUDOERS_FILE) < 'card-machine-host');
  });
});

describe("ubuntu's password", () => {
  it('is set from the hash while the account is locked, on stdin, and never reported', () => {
    const box = machine();
    const report = provisionBreakGlass(HOST, box.box);
    assert.deepEqual(report.password, { status: 'set', reason: '' });
    assert.deepEqual(box.seen.stdin, [`ubuntu:${SHA512}\n`]);
    assert.ok(box.seen.ran.includes('chpasswd -e'));
    assert.ok(!JSON.stringify(report).includes(SHA512.slice(12)));
    assert.ok(!box.seen.ran.some(command => command.includes(SHA512)));
  });

  it('is set while the account has no password at all, and from a yescrypt hash', () => {
    const box = machine({ password: 'NP', hashFile: { kind: 'file', uid: 1000, mode: 0o600, text: YESCRYPT } });
    assert.equal(provisionBreakGlass(HOST, box.box).password.status, 'set');
    assert.deepEqual(box.seen.stdin, [`ubuntu:${YESCRYPT}\n`]);
  });

  it('is left alone once set, and the hash file is not read again', () => {
    const box = machine({ password: 'P' });
    assert.deepEqual(provisionBreakGlass(HOST, box.box).password, { status: 'present', reason: '' });
    assert.equal(box.seen.hashReads, 0);
    assert.deepEqual(box.seen.stdin, []);
  });

  const waits: { guard: string; options: Parameters<typeof machine>[0]; says: string }[] = [
    { guard: 'a missing file', options: { hashFile: { kind: 'missing' } }, says: 'no hash at' },
    { guard: 'a symlink', options: { hashFile: { kind: 'symlink' } }, says: 'is a symlink' },
    { guard: 'something other than a regular file', options: { hashFile: { kind: 'other' } }, says: 'not a regular file' },
    { guard: 'the wrong owner', options: { hashFile: { kind: 'file', uid: 0, mode: 0o600, text: SHA512 } }, says: 'owned by uid 0, not 1000' },
    { guard: 'the wrong mode', options: { hashFile: { kind: 'file', uid: 1000, mode: 0o644, text: SHA512 } }, says: 'mode 0644, not 0600' },
    { guard: 'an MD5 hash', options: { hashFile: { kind: 'file', uid: 1000, mode: 0o600, text: '$1$abcdefgh$abcdefghijklmnopqrstuv\n' } }, says: 'does not hold one' },
    { guard: 'a second line', options: { hashFile: { kind: 'file', uid: 1000, mode: 0o600, text: `${SHA512}\n${SHA512}\n` } }, says: 'does not hold one' },
    { guard: 'a short digest', options: { hashFile: { kind: 'file', uid: 1000, mode: 0o600, text: SHA512.slice(0, -1) } }, says: 'does not hold one' },
    { guard: 'sshd allowing passwords globally', options: { sshd: context => (context === '' ? ALLOWS : REFUSES) }, says: 'sshd -T allows' },
    {
      guard: 'sshd allowing passwords from localhost',
      options: { sshd: context => (context.includes('127.0.0.1') ? ALLOWS : REFUSES) },
      says: 'sshd -T -C user=ubuntu,host=localhost,addr=127.0.0.1 allows',
    },
    {
      guard: 'sshd allowing passwords from outside',
      options: { sshd: context => (context.includes('203.0.113.1') ? ALLOWS : REFUSES) },
      says: 'sshd -T -C user=ubuntu,host=x,addr=203.0.113.1 allows',
    },
    {
      guard: 'sshd allowing keyboard-interactive logins',
      options: { sshd: context => (context.includes('203.0.113.1') ? REFUSES.replace('kbdinteractiveauthentication no', 'kbdinteractiveauthentication yes') : REFUSES) },
      says: 'allows password or keyboard-interactive logins',
    },
  ];
  for (const { guard, options, says } of waits) {
    it(`waits on ${guard}`, () => {
      const box = machine(options);
      const report = provisionBreakGlass(HOST, box.box);
      assert.equal(report.password.status, 'waiting');
      assert.ok(report.password.reason.includes(says), report.password.reason);
      assert.deepEqual(box.seen.stdin, []);
      assert.equal(box.seen.password, 'L');
    });
  }
});

describe("ubuntu's effective grant", () => {
  it('holds only the card-machine-host verbs and break-glass after an install', () => {
    assert.deepEqual(provisionBreakGlass(HOST, machine().box).findings, []);
  });

  it('reports a NOPASSWD grant nobody expected', () => {
    const otherGrants = entry('/etc/sudoers.d/90-cloud-init-users', ['ALL'], '!authenticate', ['ALL']);
    const report = provisionBreakGlass(HOST, machine({ otherGrants }).box);
    assert.deepEqual(report.findings, ['/etc/sudoers.d/90-cloud-init-users: (ALL) !authenticate ALL']);
  });

  it('reports a host verb that is not on the allowlist, and sudo -n working', () => {
    const otherGrants = entry('/etc/sudoers.d/card-machine-host', ['root'], '!authenticate', ['/usr/local/sbin/card-machine-host restart sshd.service']);
    const report = provisionBreakGlass(HOST, machine({ otherGrants, sudoWithoutPassword: true }).box);
    assert.deepEqual(report.findings, ['ubuntu runs sudo -n true without a password', '/etc/sudoers.d/card-machine-host: (root) !authenticate /usr/local/sbin/card-machine-host restart sshd.service']);
  });

  it('tells lockdown that only a passwordless ALL is the blanket grant', () => {
    assert.equal(grantsOf(listing(HOST_ENTRY, BREAK_GLASS_ENTRY)).some(isBlanketGrant), false);
    assert.equal(grantsOf(listing(HOST_ENTRY, entry('/etc/sudoers.d/90-cloud-init-users', ['ALL'], '!authenticate', ['ALL']))).some(isBlanketGrant), true);
  });
});

describe('reading the hash file on the box', () => {
  const roots: string[] = [];
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
  const scratch = (): string => {
    const directory = mkdtempSync(join(tmpdir(), 'break-glass-'));
    roots.push(directory);
    return directory;
  };

  it('reads a regular file with its owner and mode', () => {
    const path = join(scratch(), 'ubuntu-password.hash');
    writeFileSync(path, `${SHA512}\n`, { mode: 0o600 });
    assert.deepEqual(hostBox.readHashFile(path), { kind: 'file', uid: process.getuid?.(), mode: 0o600, text: `${SHA512}\n` });
  });

  it('refuses to follow a symlink, and says when nothing is there', () => {
    const directory = scratch();
    const target = join(directory, 'target');
    writeFileSync(target, SHA512, { mode: 0o600 });
    symlinkSync(target, join(directory, 'link'));
    assert.deepEqual(hostBox.readHashFile(join(directory, 'link')), { kind: 'symlink' });
    assert.deepEqual(hostBox.readHashFile(join(directory, 'absent')), { kind: 'missing' });
  });
});
