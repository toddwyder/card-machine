// What the one privileged tool on this box will and will not do.
//
// The point of these tests is the refusal, not the deploy: `deploy` builds and restarts live
// services, and a test cannot run it. Everything that decides whether `deploy` is even reachable is
// pure, and the refusals have to happen before systemctl is touched — a `restart sshd.service` that
// got as far as `systemctl restart` would be the whole hole this file closes.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { HOST_PACKAGES, LAUNCHER_USER, LIVE_UNITS, PROXY_UNIT, RUNUSER, Refusal, SWAP_DISABLED_MARK, RELEASE_BUILD_RESERVE_KIB, VIEW_UNIT, assertPayloadAnswers, ensureNoSwap, exportTree, fstabWithoutSwap, handOverSealedSecrets, isCommitSha, isLiveUnit, prerequisiteSteps, pruneReleases, releaseDirectory, swapsInUseKiB, USAGE } from './host.ts';
import { fingerprint } from './secret-zero.ts';

const cli = join(import.meta.dirname, 'host.ts');

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();

function host(...args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failed.status ?? -1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

// A directory name and two git arguments, so the shape is checked here and nowhere else.
test('a release is named by a full commit sha and by nothing else', () => {
  assert.equal(isCommitSha('b'.repeat(40)), true);
  assert.equal(isCommitSha('B'.repeat(40)), false, 'git prints lower case');
  assert.equal(isCommitSha('b'.repeat(39)), false);
  assert.equal(isCommitSha(`${'b'.repeat(39)}x`), false);
  assert.equal(isCommitSha(''), false);
  assert.equal(isCommitSha('refs/heads/main'), false);
  assert.equal(releaseDirectory('b'.repeat(40)), join('/srv/card-machine/releases', 'b'.repeat(40)));
  assert.throws(
    () => releaseDirectory('origin/main'),
    (error: Error) => error.message.includes('not a commit sha'),
  );
});

// Two names, both literals, both in the unit files this repository ships. A third is not this file's
// business even if it is a real unit.
test('the units this tool acts on are the two it ships, and no others', () => {
  assert.deepEqual(LIVE_UNITS, [PROXY_UNIT, VIEW_UNIT]);
  assert.equal(isLiveUnit('card-machine-mastra.service'), true);
  assert.equal(isLiveUnit('card-machine-run-view.service'), true);
  for (const foreign of ['sshd.service', 'actions.runner.toddwyder-card-machine.card-machine-vps.service', 'card-machine-mastra', '']) {
    assert.equal(isLiveUnit(foreign), false);
  }
});

test('restart refuses a unit outside the list before anything is restarted', () => {
  const result = host('restart', 'sshd.service');
  assert.equal(result.status, 64);
  assert.ok(result.stderr.includes('not a unit this file restarts'), result.stderr);
});

test('status refuses a unit outside the list, and a bare name for one inside it', () => {
  const foreign = host('status', 'sshd.service');
  assert.equal(foreign.status, 64);
  assert.ok(foreign.stderr.includes('not a unit this file reads'), foreign.stderr);

  // The names in the rule carry `.service`; `status card-machine-mastra` is a different string and is
  // refused rather than guessed at.
  const bare = host('status', 'card-machine-mastra');
  assert.equal(bare.status, 64);
});

test('a verb with no argument, or one with too many, is refused with the usage', () => {
  assert.equal(host('restart').status, 64);
  assert.equal(host('status').status, 64);
  assert.equal(host('deploy', 'extra').status, 64);
  const unknown = host('systemctl-stop-everything');
  assert.equal(unknown.status, 64);
  assert.ok(unknown.stderr.includes(USAGE.split('\n')[0]), 'a refusal says what the tool does do');
});

// The second live deploy built a whole release and then died on `spawn runuser ENOENT`: the smoke
// child is handed its own PATH, and `runuser` is in /usr/sbin, which that PATH does not carry. A name
// looked up in a PATH is a name this file does not control, so every external binary it runs is named
// by full path. This is the check that keeps it that way.
test('the uid switch is named by full path, not looked up in a PATH it hands its own child', () => {
  assert.ok(RUNUSER.startsWith('/'), `RUNUSER is a path, not a name: ${RUNUSER}`);
  accessSync(RUNUSER, constants.X_OK);

  const source = readFileSync(join(import.meta.dirname, 'host.ts'), 'utf8');
  const code = source
    .split('\n')
    .filter(line => !line.trimStart().startsWith('//'))
    .join('\n');
  assert.ok(!code.includes("'runuser'"), 'a bare `runuser` is resolved in whatever PATH the child is given');
});

// The first live deploy died in `git archive` with ENOBUFS: the tree was larger than the megabyte
// execFileSync keeps by default, and the release was never exported. The tree this file exports is
// whatever main is, so the test writes one bigger than that default and requires it intact.
test('a tree larger than the default pipe buffer is exported whole', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-host-export-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const work = join(root, 'work');
  git(root, ['init', '--quiet', work]);
  git(work, ['config', 'user.email', 'test@example.com']);
  git(work, ['config', 'user.name', 'test']);
  const large = Buffer.alloc(4 * 1024 * 1024, 'x');
  writeFileSync(join(work, 'machine.tar'), large);
  writeFileSync(join(work, 'README.md'), 'a small file beside it\n');
  git(work, ['add', '--all']);
  git(work, ['commit', '--quiet', '--message', 'the tree']);
  const sha = git(work, ['rev-parse', 'HEAD']);

  const mirror = join(root, 'mirror.git');
  execFileSync('git', ['clone', '--quiet', '--bare', work, mirror], { encoding: 'utf8', env: GIT_ENV });

  const release = join(root, 'release');
  exportTree(sha, release, mirror);

  assert.equal(statSync(join(release, 'machine.tar')).size, large.length);
  assert.equal(execFileSync('cat', [join(release, 'README.md')], { encoding: 'utf8' }), 'a small file beside it\n');
});

// A release is about three gigabytes. Keeping every one filled the disk after four merges, and the
// deploy job is now the only way anything reaches the box. What this must never do is delete the
// release being served or the one a failed deploy would return to.
const sha1 = '1'.repeat(40);
const sha2 = '2'.repeat(40);
const sha3 = '3'.repeat(40);
const sha4 = '4'.repeat(40);

test('a deploy removes every release it is not serving and could not return to', () => {
  const removed: string[] = [];
  const gone = pruneReleases([sha4, sha3], [sha1, sha2, sha3, sha4], path => removed.push(path));

  assert.deepEqual(gone.slice().sort(), [sha1, sha2]);
  assert.deepEqual(removed.slice().sort(), [join('/srv/card-machine/releases', sha1), join('/srv/card-machine/releases', sha2)]);
});

// The newest directory on the box can be a half-built release from a deploy that died. A rule that
// kept "the newest few" would keep that and delete the release the last deploy published: a
// fallback that cannot serve in place of one that can.
test('a half-built release is not kept in place of the one a deploy would return to', () => {
  const removed: string[] = [];
  // cefc0de is the 4K directory the first failed deploy left behind; b75f49b is what was serving
  // before this deploy published.
  const halfBuilt = 'c'.repeat(40);
  const previous = 'b'.repeat(40);
  const gone = pruneReleases([sha4, previous], [halfBuilt, previous, sha4], path => removed.push(path));

  assert.deepEqual(gone, [halfBuilt]);
  assert.ok(!removed.some(path => path.endsWith(previous)), 'the release a failed deploy returns to stays');
});

test('a first deploy with nothing to return to still removes only what it is not serving', () => {
  const removed: string[] = [];
  const gone = pruneReleases([sha4], ['not-a-sha', sha2, sha4], path => removed.push(path));

  assert.deepEqual(gone, [sha2]);
  assert.ok(!removed.some(path => path.endsWith('not-a-sha')), 'a directory this file did not name is not its to delete');
});

// The installed tool is a loader now, so the deploy does not install itself; what it must still prove
// is that the payload it is about to publish can start, because the loader runs that payload on the
// next deploy and one that cannot reach its top level would leave the box unable to deploy at all.
// The release's own copy is asked the same question the loader asks it.
const payloadThatAnswers = `export {};\nconsole.log('ok');\n`;

const payloadThatDoesNot = `export {};\nprocess.exitCode = 1;\n`;

const releaseWith = (root: string, body: string | undefined): string => {
  const release = join(root, 'releases', 'a'.repeat(40));
  mkdirSync(join(release, 'scripts', 'server'), { recursive: true });
  if (body !== undefined) writeFileSync(join(release, 'scripts', 'server', 'host.ts'), body);
  return release;
};

test('a payload that answers the handshake is published', () => {
  const root = mkdtempSync(join(tmpdir(), 'card-host-payload-'));
  try {
    assert.doesNotThrow(() => assertPayloadAnswers(releaseWith(root, payloadThatAnswers)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A release with no payload in it would leave the loader nothing to run, and the next deploy would be
// the one that discovered it.
test('a release with no payload is refused before the symlink moves', () => {
  const root = mkdtempSync(join(tmpdir(), 'card-host-nopayload-'));
  try {
    assert.throws(
      () => assertPayloadAnswers(releaseWith(root, undefined)),
      (error: Error) => error.message.includes('nothing for the loader to run'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a payload that cannot answer is refused, so it is never published', () => {
  const root = mkdtempSync(join(tmpdir(), 'card-host-brokenpayload-'));
  try {
    assert.throws(
      () => assertPayloadAnswers(releaseWith(root, payloadThatDoesNot)),
      (error: Error) => error.message.includes('did not answer --handshake'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// This file is what the shim runs as root, so an entry check that misses its own invocation is a
// deploy that reports success and does nothing. node reports import.meta.filename with symlinks
// resolved, so the check has to resolve argv[1] before comparing. The repair step proved that the
// hard way on 7 Dec; this is the same failure, tested by running the file through a link.
test('the entry check sees through a symlink to this file', t => {
  const root = mkdtempSync(join(tmpdir(), 'host-entry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const throughLink = join(root, 'host.ts');
  symlinkSync(cli, throughLink);
  const answer = execFileSync(process.execPath, [throughLink, '--handshake'], { encoding: 'utf8', cwd: root }).trim();
  assert.equal(answer, 'ok');
});

// The deploy job runs `card-machine-host deploy | tee /tmp/card-deploy.json` and parses that file as
// the deploy's report. One line of commentary on stdout would turn a deploy that published into a
// failed step, so this proves the handoff is silent there whatever it found, and that what it did
// say is in the result the job reads.
test('the sealed-secret handoff says nothing on stdout, and reports what it did', async t => {
  const root = mkdtempSync(join(tmpdir(), 'card-host-sealed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sealed = join(root, 'sealed');
  const publicFile = join(root, 'secret-zero-public.json');
  mkdirSync(sealed);
  // Not an envelope, so this is the path where the handoff has something to say about an entry it
  // could not open. It is left in place and named in the result rather than thrown or printed.
  writeFileSync(join(sealed, 'junk.json'), '{"not":"an envelope"}\n');

  const written: string[] = [];
  const writing = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  let result: Awaited<ReturnType<typeof handOverSealedSecrets>>;
  try {
    result = await handOverSealedSecrets({ directory: join(root, 'keys'), sealed, publicFile });
  } finally {
    process.stdout.write = writing;
  }

  assert.deepEqual(written, [], 'the deploy report is on stdout and nothing else may be');
  assert.deepEqual(result.taken, []);
  assert.equal(result.refused.length, 1);
  assert.equal(result.refused[0].envelope, 'junk.json');
  // The public half travels in the same report, so the person sealing never runs anything on the box.
  const published = JSON.parse(result.publishedKey) as Record<string, unknown>;
  assert.equal(published.kty, 'EC');
  assert.equal(published.d, undefined, 'a private key in the deploy report is the whole leak');
  // Silence is only safe if the drop directory is still a drop directory.
  assert.equal(statSync(sealed).mode & 0o7777, 0o1733);
  assert.equal(statSync(publicFile).mode & 0o777, 0o644);
  const page = readFileSync(publicFile, 'utf8');
  assert.deepEqual(JSON.parse(page).publicKey, published);
  assert.equal(page.includes('"d"'), false);
  assert.equal(page.includes('/etc/card-machine'), false, 'slot names and status, never a path');
  assert.equal(result.fingerprint, fingerprint(published));
});

test('a lone copy of this file answers the handshake', t => {
  const root = mkdtempSync(join(tmpdir(), 'host-alone-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  copyFileSync(cli, join(root, 'host.ts'));
  const answer = execFileSync(process.execPath, [join(root, 'host.ts'), '--handshake'], { encoding: 'utf8', cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  assert.equal(answer, 'ok');
});

// The deploy is the only path to root, so what cards in containers need from the box is installed
// there. A box that already has it is left alone, and a box that has part of it gets only the rest.
test('a box that already has every prerequisite gets no step', () => {
  const steps = prerequisiteSteps({ installed: () => true, userExists: () => true, groups: () => ['card-launcher', 'docker'] });
  assert.deepEqual(steps, []);
});

test('a bare box gets the packages, the launcher user, and docker for that user only', () => {
  const steps = prerequisiteSteps({ installed: () => false, userExists: () => false, groups: () => [] });
  assert.deepEqual(steps.map(([command]) => command), ['apt-get', 'useradd', 'usermod']);
  assert.deepEqual(steps[0]?.[1], ['install', '-y', ...HOST_PACKAGES]);
  assert.ok(steps[1]?.[1].includes('/usr/sbin/nologin'), 'nobody logs in as the launcher');
  assert.deepEqual(steps[2]?.[1], ['-aG', 'docker', LAUNCHER_USER]);
});

test('a launcher user without docker is added to it, and only the missing package is installed', () => {
  const steps = prerequisiteSteps({ installed: name => name === 'uidmap', userExists: () => true, groups: () => ['card-launcher'] });
  assert.deepEqual(steps, [['apt-get', ['install', '-y', 'slirp4netns']], ['usermod', ['-aG', 'docker', LAUNCHER_USER]]]);
});

const SWAPS_IN_USE = 'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n/swapfile                               file\t\t2097148\t\t739808\t\t-2\n';
const SWAPS_OFF = 'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n';
const SWAP_FSTAB = 'LABEL=cloudimg-rootfs\t/\t ext4\tdiscard,commit=30,errors=remount-ro\t0 1\n# /swapfile none swap sw 0 0 is how it used to be written\n/swapfile none swap sw 0 0\n';
const meminfo = (availableKiB: number | string): string => `MemTotal:        7938172 kB\nMemAvailable:   ${String(availableKiB)} kB\n`;

const swapBox = (t: { after: (fn: () => void) => void }, options: { swaps: string; available: number | string; fstab: string; takes?: boolean }) => {
  const root = mkdtempSync(join(tmpdir(), 'host-swap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = { swaps: join(root, 'swaps'), meminfo: join(root, 'meminfo'), fstab: join(root, 'fstab'), fstabBefore: join(root, 'fstab.before-no-swap') };
  writeFileSync(files.swaps, options.swaps);
  writeFileSync(files.meminfo, meminfo(options.available));
  writeFileSync(files.fstab, options.fstab, { mode: 0o644 });
  const box = { files, swapoffs: 0, ensure: (): string[] => ensureNoSwap(files, () => {
    box.swapoffs += 1;
    if (options.takes !== false) writeFileSync(files.swaps, SWAPS_OFF);
  }) };
  return box;
};

const refusedWith = (text: string) => (error: Error): boolean => error instanceof Refusal && error.message.includes(text);

test('active swap usage is read in KiB', () => {
  assert.deepEqual(swapsInUseKiB(SWAPS_IN_USE), [739808]);
  assert.deepEqual(swapsInUseKiB(SWAPS_OFF), []);
});

test('a box with no swap, running or in fstab, gets no step and no file touched', t => {
  const b = swapBox(t, { swaps: SWAPS_OFF, available: 1, fstab: '# /swapfile none swap sw 0 0\n' });
  assert.deepEqual(b.ensure(), []);
  assert.equal(b.swapoffs, 0);
  assert.equal(existsSync(b.files.fstabBefore), false);
});

test('swap is turned off now and for the next boot, the original fstab kept beside it, and a rerun changes nothing', t => {
  const b = swapBox(t, { swaps: SWAPS_IN_USE, available: 5339000, fstab: SWAP_FSTAB });
  assert.deepEqual(b.ensure(), ['swapoff -a', `commented every swap line in ${b.files.fstab}`]);
  const after = readFileSync(b.files.fstab, 'utf8');
  assert.equal(after, SWAP_FSTAB.replace('\n/swapfile', `\n${SWAP_DISABLED_MARK}/swapfile`));
  assert.equal(readFileSync(b.files.fstabBefore, 'utf8'), SWAP_FSTAB);
  assert.equal(statSync(b.files.fstab).mode & 0o777, 0o644);

  assert.deepEqual(b.ensure(), []);
  assert.equal(b.swapoffs, 1);
  assert.equal(readFileSync(b.files.fstab, 'utf8'), after);
  assert.equal(readFileSync(b.files.fstabBefore, 'utf8'), SWAP_FSTAB, 'a later deploy keeps the first copy');
});

test('swap that memory cannot take back is refused before anything changes, and just enough is not refused', t => {
  const short = swapBox(t, { swaps: SWAPS_IN_USE, available: 739808 + RELEASE_BUILD_RESERVE_KIB - 1, fstab: SWAP_FSTAB });
  assert.throws(() => short.ensure(), refusedWith('nothing was changed'));
  assert.equal(short.swapoffs, 0);
  assert.equal(readFileSync(short.files.fstab, 'utf8'), SWAP_FSTAB);
  assert.equal(existsSync(short.files.fstabBefore), false);

  const enough = swapBox(t, { swaps: SWAPS_IN_USE, available: 739808 + RELEASE_BUILD_RESERVE_KIB, fstab: SWAP_FSTAB });
  assert.equal(enough.ensure().length, 2);
});

test('a number the kernel files do not hold is refused, never read as zero, a guess or hex', t => {
  for (const used of ['lots', '0x7fffffff', '1e3', '-5', '']) {
    const b = swapBox(t, { swaps: `${SWAPS_OFF}/swapfile file 2097148 ${used}`, available: 5339000, fstab: SWAP_FSTAB });
    assert.throws(() => b.ensure(), refusedWith('not a number of KiB'), `used "${used}"`);
    assert.equal(b.swapoffs, 0);
  }
  for (const available of ['plenty', '9.5', '']) {
    const b = swapBox(t, { swaps: SWAPS_IN_USE, available, fstab: SWAP_FSTAB });
    assert.throws(() => b.ensure(), refusedWith('nothing was changed'), `available "${available}"`);
    assert.equal(b.swapoffs, 0);
  }
  const noLine = swapBox(t, { swaps: SWAPS_IN_USE, available: 1, fstab: SWAP_FSTAB });
  writeFileSync(noLine.files.meminfo, 'MemTotal: 1 kB\n');
  assert.throws(() => noLine.ensure(), refusedWith('MemAvailable'));
});

test('swap off now but in fstab gets only the fstab change; swap on but not in fstab gets only swapoff', t => {
  const inFstab = swapBox(t, { swaps: SWAPS_OFF, available: 1, fstab: SWAP_FSTAB });
  assert.deepEqual(inFstab.ensure(), [`commented every swap line in ${inFstab.files.fstab}`]);
  assert.equal(inFstab.swapoffs, 0);

  const bare = 'LABEL=BOOT /boot ext4 defaults 0 2\n';
  const running = swapBox(t, { swaps: SWAPS_IN_USE, available: 5339000, fstab: bare });
  assert.deepEqual(running.ensure(), ['swapoff -a']);
  assert.equal(readFileSync(running.files.fstab, 'utf8'), bare);
});

test('swap still there after swapoff is a refusal, not a success', t => {
  const b = swapBox(t, { swaps: SWAPS_IN_USE, available: 5339000, fstab: SWAP_FSTAB, takes: false });
  assert.throws(() => b.ensure(), refusedWith('still has swap'));
});

test('only swap lines change: other lines, comments and a missing final newline stay as written', () => {
  const text = 'a / ext4 defaults 0 1\n#/s none swap sw 0 0\n/s\tnone\tswap\tsw\t0\t0\n/t none swap sw 0 0';
  assert.equal(fstabWithoutSwap(text), `a / ext4 defaults 0 1\n#/s none swap sw 0 0\n${SWAP_DISABLED_MARK}/s\tnone\tswap\tsw\t0\t0\n${SWAP_DISABLED_MARK}/t none swap sw 0 0`);
});
