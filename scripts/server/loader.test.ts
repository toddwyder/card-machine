// The installed deploy tool is a loader, and these are the two things it must never get wrong.
//
// First, what it runs: only a payload inside a release, owned by root, that nothing else may write,
// and only after that payload has answered the handshake. A payload chosen off a path, or run because
// it exists, would turn one bad merge into a box that runs whatever the merge said as root.
//
// Second, that a payload which will not start is not the end of the box. The release the last deploy
// switched away from is a complete deploy tool one commit behind, and it can still publish main, so
// falling back to it is the difference between a box that fixes itself and a box that needs a person
// at a console.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { HANDSHAKE_ANSWER, PAYLOAD, answers, choosePayload, invokedAs, payloadPath } from './loader.ts';

const GOOD = `export {};\nconsole.log('${HANDSHAKE_ANSWER}');\n`;
const SILENT = `export {};\n`;

type Stats = { uid: number; mode: number };

interface Box {
  root: string;
  releases: string;
  directories: string[];
  /** Resolves a path as written, and answers for the file it finds. */
  real: (path: string) => string;
  stats: (path: string) => Stats;
}

// A box's own shape, without needing to be root: two release directories under a tree, and the three
// facts the loader judges them by — where the path really resolves, who owns it and what mode it has —
// supplied by the test instead of by the filesystem it happens to run on.
const fakeBox = (t: { after: (fn: () => void) => void }, versions: (string | undefined)[]): Box => {
  const root = mkdtempSync(join(tmpdir(), 'loader-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const releases = join(root, 'releases');
  const directories = versions.map((body, index) => {
    const directory = join(releases, `release${String(index)}`);
    mkdirSync(join(directory, 'scripts', 'server'), { recursive: true });
    if (body !== undefined) writeFileSync(join(directory, PAYLOAD), body);
    return directory;
  });
  return {
    root,
    releases,
    directories,
    real: path => {
      // What realpath does with a name that is not there: the payload has nothing to run.
      if (!existsSync(path)) throw new Error(`no file at ${path}`);
      return path;
    },
    stats: () => ({ uid: 0, mode: 0o644 }),
  };
};

test('a payload is read from the release the loader was pointed at', t => {
  const box = fakeBox(t, [GOOD]);
  const found = payloadPath(box.directories[0]!, box.real, box.stats, `${box.releases}/`);
  assert.equal(found, join(box.directories[0]!, PAYLOAD));
});

test('a release with no payload has nothing to run', t => {
  const box = fakeBox(t, [undefined]);
  assert.equal(payloadPath(box.directories[0]!, box.real, box.stats, `${box.releases}/`), undefined);
  assert.equal(existsSync(join(box.directories[0]!, PAYLOAD)), false);
});

// Where a path resolves is what decides, not how it is spelled: a symlink placed inside a release is
// still a way to make root run a file somewhere else.
test('a payload that resolves outside the releases directory is not run', t => {
  const box = fakeBox(t, [GOOD]);
  const outside = join(box.root, 'elsewhere', PAYLOAD);
  const real = (): string => outside;
  assert.equal(payloadPath(box.directories[0]!, real, box.stats, `${box.releases}/`), undefined);
});

// The release is root-owned, so this is a second lock rather than the first: a file replaced by
// anything but root must not run even though the symlink that named it is unchanged.
test('a payload anyone but root owns, or that anyone may write, is not run', t => {
  const box = fakeBox(t, [GOOD]);
  const base = `${box.releases}/`;
  assert.equal(payloadPath(box.directories[0]!, box.real, () => ({ uid: 1000, mode: 0o644 }), base), undefined);
  assert.equal(payloadPath(box.directories[0]!, box.real, () => ({ uid: 0, mode: 0o664 }), base), undefined);
  assert.equal(payloadPath(box.directories[0]!, box.real, () => ({ uid: 0, mode: 0o646 }), base), undefined);
  assert.equal(payloadPath(box.directories[0]!, box.real, () => ({ uid: 0, mode: 0o600 }), base), join(box.directories[0]!, PAYLOAD));
});

test('the handshake is what decides whether a payload may run', () => {
  assert.equal(answers('/anywhere', process.execPath, () => ({ status: 0, stdout: `${HANDSHAKE_ANSWER}\n` })), true);
  assert.equal(answers('/anywhere', process.execPath, () => ({ status: 1, stdout: HANDSHAKE_ANSWER })), false, 'a non-zero exit is not an answer');
  assert.equal(answers('/anywhere', process.execPath, () => ({ status: 0, stdout: 'FragmentPath=x' })), false, 'anything but ok is not an answer');
  assert.equal(answers('/anywhere', process.execPath, () => ({ status: 0, stdout: undefined })), false, 'silence is not an answer');
});

test('current is preferred, and the previous release is not needed while current answers', t => {
  const box = fakeBox(t, [GOOD, GOOD]);
  const chosen = choosePayload(
    process.execPath,
    () => ({ status: 0, stdout: HANDSHAKE_ANSWER }),
    // The loader's own two paths, in the order it asks them.
    [box.directories[0]!, box.directories[1]!],
    box.real,
    box.stats,
    `${box.releases}/`,
  );
  assert.equal(chosen.fellBack, false);
  assert.equal(chosen.payload, join(box.directories[0]!, PAYLOAD));
});

test('a payload that will not answer falls back to the release the last deploy switched away from', t => {
  const box = fakeBox(t, [SILENT, GOOD]);
  const execute = (_node: string, args: string[]) => ({
    status: args[0]!.startsWith(box.directories[1]!) ? 0 : 1,
    stdout: HANDSHAKE_ANSWER,
  });
  const chosen = choosePayload(process.execPath, execute, [box.directories[0]!, box.directories[1]!], box.real, box.stats, `${box.releases}/`);
  assert.equal(chosen.fellBack, true);
  assert.equal(chosen.payload, join(box.directories[1]!, PAYLOAD));
});

test('with no release it can run, the loader says why instead of running a file', t => {
  const box = fakeBox(t, [SILENT, SILENT]);
  assert.throws(
    () => choosePayload(process.execPath, () => ({ status: 1, stdout: '' }), [box.directories[0]!, box.directories[1]!], box.real, box.stats, `${box.releases}/`),
    (error: Error) => error.message.includes('no release this box can run the deploy tool from'),
  );
});

// The installed file is run as root, so an entry check that misses its own invocation is the worst
// failure in this repository: a deploy that does nothing and exits 0. node reports import.meta.filename
// with symlinks resolved, so a copy reached through a symlink must still be recognised.
test('the entry check sees through a symlink to this file', t => {
  const root = mkdtempSync(join(tmpdir(), 'loader-entry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const throughLink = join(root, 'host.ts');
  symlinkSync(join(import.meta.dirname, 'loader.ts'), throughLink);
  assert.equal(invokedAs(['/usr/local/bin/node', throughLink]), realpathSync(join(import.meta.dirname, 'loader.ts')));
});
