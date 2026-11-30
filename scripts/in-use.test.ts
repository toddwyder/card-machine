// These tests use real folders. The rule exists because a folder's own modification time ignores
// edits to files inside it, so a made-up mtime would not have caught the bug that removed worktrees
// people had been editing for days.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { folderInUse, IN_USE_WINDOW_MS, inUseReason, lastChangedMs, processUsesPath } from './in-use.ts';

const EIGHT_DAYS_MS = 8 * 24 * 60 * 60 * 1000;
const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const fixture = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'in-use-'));
  roots.push(root);
  return root;
};

const backdate = (path: string, ms: number): void => {
  const seconds = ms / 1000;
  utimesSync(path, seconds, seconds);
};

const deepFolder = (path: string, at: number): string => {
  const deep = join(path, 'src', 'nested');
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, 'a.ts'), 'export const a = 1;\n');
  for (const target of [path, join(path, 'src'), deep, join(deep, 'a.ts')]) backdate(target, at);
  return join(deep, 'a.ts');
};

test('a folder eight days old with one file two levels down edited now is in use', () => {
  const root = fixture();
  const now = Date.now();
  const folder = join(root, 'card-jul-426-1');
  mkdirSync(folder);
  const file = deepFolder(folder, now - EIGHT_DAYS_MS);
  assert.equal(folderInUse(folder, { now }), null, 'before the edit the folder is old enough to remove');

  writeFileSync(file, 'export const a = 2;\n');
  backdate(folder, now - EIGHT_DAYS_MS);
  backdate(join(folder, 'src'), now - EIGHT_DAYS_MS);
  backdate(join(folder, 'src', 'nested'), now - EIGHT_DAYS_MS);
  assert.equal(folderInUse(folder, { now }), 'Something inside changed in the last day');
});

test('the same folder with nothing edited since is not in use', () => {
  const root = fixture();
  const now = Date.now();
  const folder = join(root, 'card-jul-426-2');
  mkdirSync(folder);
  deepFolder(folder, now - EIGHT_DAYS_MS);
  assert.equal(folderInUse(folder, { now }), null);
  assert.ok((lastChangedMs(folder) ?? 0) <= now - EIGHT_DAYS_MS + 1000);
});

test('a folder a running child process works in is in use however old it is', async () => {
  const root = fixture();
  const now = Date.now();
  const folder = join(root, 'card-jul-426-3');
  mkdirSync(folder);
  deepFolder(folder, now - EIGHT_DAYS_MS);
  assert.equal(folderInUse(folder, { now }), null);

  const child = spawn('sleep', ['30'], { cwd: folder, stdio: 'ignore' });
  try {
    const deadline = Date.now() + 5000;
    while (processUsesPath(folder) !== true && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(processUsesPath(folder), true);
    assert.equal(folderInUse(folder, { now }), 'A running process is working in it');
  } finally {
    child.kill('SIGKILL');
  }
});

test('a folder whose files could not be read is kept in use', () => {
  assert.equal(inUseReason({ lastChangedMs: null, processUses: false }), 'Could not read when anything inside last changed');
  assert.equal(inUseReason({ lastChangedMs: Date.now(), processUses: null }), 'Could not tell whether a process is using it');
  assert.equal(inUseReason({ lastChangedMs: Date.now() - IN_USE_WINDOW_MS - 1000, processUses: false }), null);
});

test('a folder that does not exist here is kept; it may belong to another machine', () => {
  const root = fixture();
  assert.equal(folderInUse(join(root, 'not-on-this-machine')), 'Could not read the folder');
});
