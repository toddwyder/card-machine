import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parsePstackModels, pstackModelsFile, readRoleModel, resolveRoleModel } from './models.ts';

test('pstackModelsFile defaults to ~/.agents/pstack-models.md and honors PSTACK_MODELS_FILE', () => {
  const prev = process.env.PSTACK_MODELS_FILE;
  try {
    delete process.env.PSTACK_MODELS_FILE;
    assert.equal(pstackModelsFile('/tmp/fake-home'), join('/tmp/fake-home', '.agents', 'pstack-models.md'));
    process.env.PSTACK_MODELS_FILE = '/tmp/custom-models.md';
    assert.equal(pstackModelsFile('/tmp/fake-home'), '/tmp/custom-models.md');
  } finally {
    if (prev === undefined) delete process.env.PSTACK_MODELS_FILE;
    else process.env.PSTACK_MODELS_FILE = prev;
  }
});

test('parsePstackModels reads comma-separated roles and normalizes spaces and hyphens', () => {
  const parsed = parsePstackModels([
    '# comment',
    'feature, refactoring: prov/m-feat',
    'Shipping verifier: prov/m-verif',
    'shipping: prov/m-ship',
  ].join('\n'));
  assert.equal(parsed.get('feature'), 'prov/m-feat');
  assert.equal(parsed.get('refactoring'), 'prov/m-feat');
  assert.equal(parsed.get('shipping-verifier'), 'prov/m-verif');
  assert.equal(parsed.get('shipping'), 'prov/m-ship');
});

test('readRoleModel reads any role line, and an inherited or auto value is not a model', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pstack-models-test-'));
  try {
    const file = join(dir, 'pstack-models.md');
    writeFileSync(file, [
      'root, owner: prov/root-a, prov/root-a-fallback',
      'verifier: inherit-parent',
      'janitor: auto',
    ].join('\n'));
    assert.equal(readRoleModel('owner', file), 'prov/root-a');
    assert.equal(resolveRoleModel(parsePstackModels('verifier: inherit-parent'), 'verifier'), null);
    assert.equal(resolveRoleModel(parsePstackModels('janitor: auto'), 'janitor'), null);
    assert.throws(() => readRoleModel('verifier', file), (err: unknown) => {
      const msg = String((err as Error)?.message ?? err);
      return msg.includes('Missing model line "verifier"') && msg.includes(file);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an empty or missing models file refuses with the missing role and the file path', () => {
  const source = readFileSync(new URL('./models.ts', import.meta.url), 'utf8');
  assert.equal(source.includes('roles.json'), false);
  assert.equal(source.includes('lead-model'), false);
  for (const retired of ['readCardStageModels', 'readStartModel', 'CardStageModels', 'REQUIRED_CARD_STAGES']) {
    assert.equal(
      source.includes(retired),
      false,
      `the old stage roles belong to the deleted machine (${retired})`,
    );
  }

  const dir = mkdtempSync(join(tmpdir(), 'pstack-models-empty-'));
  try {
    const empty = join(dir, 'empty-models.md');
    writeFileSync(empty, '');
    assert.throws(() => readRoleModel('owner', empty), (err: unknown) => {
      const msg = String((err as Error)?.message ?? err);
      return msg.includes('owner') && msg.includes(empty);
    });

    const nonexistent = join(dir, 'does-not-exist.md');
    assert.throws(() => readRoleModel('owner', nonexistent), (err: unknown) => {
      const msg = String((err as Error)?.message ?? err);
      return msg.includes(nonexistent);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
