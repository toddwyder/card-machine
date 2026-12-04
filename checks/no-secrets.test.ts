import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkNoSecrets, looksLikeCommandCodeKey, NO_COMMAND_CODE_KEY_MESSAGE } from './no-secrets.ts';

const repoRoot = join(import.meta.dirname, '..');
const cli = join(import.meta.dirname, 'no-secrets.ts');

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'card-no-secrets-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, content: string) => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  return { root, write };
}

test('a Command Code key is recognised, and ordinary text is not', () => {
  const key = `user_${'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z'.repeat(2)}`;
  assert.equal(looksLikeCommandCodeKey(key), true);
  assert.equal(looksLikeCommandCodeKey(`apiKey: "${key}"`), true);
  assert.equal(looksLikeCommandCodeKey('user_short'), false);
  assert.equal(looksLikeCommandCodeKey('the user_ name is fine, and so is mentioning a user in a sentence'), false);
  assert.equal(looksLikeCommandCodeKey('card-a1b2c3d4e5f6: a unit token, not an upstream key'), false);
});

test('the repository holds no Command Code key', () => {
  assert.deepEqual(checkNoSecrets(repoRoot), []);
});

test('a key checked into a source file is a finding', (t) => {
  const { root, write } = fixture(t);
  write('machine/leak.ts', `const key = 'user_${'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z'.repeat(2)}';\n`);
  const findings = checkNoSecrets(root);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.path, 'machine/leak.ts');
  assert.equal(findings[0]?.message, NO_COMMAND_CODE_KEY_MESSAGE);
});

test('a key checked into a generated settings fixture is a finding', (t) => {
  const { root, write } = fixture(t);
  write(
    'machine/fixtures/settings.json',
    `${JSON.stringify({ customProviders: [{ name: 'CommandCode', apiKey: `user_${'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z'.repeat(2)}` }] }, null, 2)}\n`,
  );
  assert.equal(checkNoSecrets(root).length, 1);
});

test('settings that carry a unit token are not findings', (t) => {
  const { root, write } = fixture(t);
  write('machine/fixtures/settings.json', `${JSON.stringify({ customProviders: [{ name: 'CommandCode', url: 'http://127.0.0.1:4477/v1', apiKey: 'card-abc123' }] })}\n`);
  assert.deepEqual(checkNoSecrets(root), []);
});

test('node_modules and build output are not read', (t) => {
  const { root, write } = fixture(t);
  write('node_modules/pkg/index.js', `module.exports = 'user_${'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z'.repeat(2)}';\n`);
  write('.next/server.js', `const k = 'user_${'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z'.repeat(2)}';\n`);
  assert.deepEqual(checkNoSecrets(root), []);
});

test('the command exits 1 when a key is planted', (t) => {
  const { root, write } = fixture(t);
  write('leak.md', `a key in docs: user_${'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z'.repeat(2)}\n`);
  const result = spawnSync(process.execPath, [cli], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('leak.md'));
});
