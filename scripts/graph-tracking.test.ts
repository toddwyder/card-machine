import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}

test('the rebuilt repository graph is never tracked', () => {
  const tracked = git('ls-files', '--', 'graphify-out').split('\n').filter(Boolean);

  assert.deepEqual(tracked, ['graphify-out/mastra/graph.json', 'graphify-out/mastra/versions.json']);
  assert.doesNotThrow(
    () => git('check-ignore', '--quiet', 'graphify-out/graph.json'),
    'graphify-out/graph.json must stay ignored: the installed hooks rewrite it after every commit, so a tracked copy leaves the checkout dirty each time',
  );
});
