import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parsePstackModels,
  pstackModelsFile,
  readCardStageModels,
  readStageModel,
  readStartModel,
} from './model-settings.ts';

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

test('readStartModel and readCardStageModels read every distinct stage line from pstack-models.md', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pstack-models-test-'));
  try {
    const file = join(dir, 'pstack-models.md');
    writeFileSync(file, [
      'build: prov/build-a',
      'babysit: prov/babysit-a',
      'shipping: prov/shipping-a',
      'shipping-verifier: prov/verifier-a',
    ].join('\n'));
    assert.equal(readStartModel(file), 'prov/build-a');
    assert.equal(readStageModel('shipping-verifier', file), 'prov/verifier-a');
    assert.deepEqual(readCardStageModels(file), {
      build: 'prov/build-a',
      babysit: 'prov/babysit-a',
      shipping: 'prov/shipping-a',
      verifier: 'prov/verifier-a',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('empty or missing pstack-models.md refuses with the missing lines and models file path', () => {
  const source = readFileSync(new URL('./model-settings.ts', import.meta.url), 'utf8');
  assert.equal(source.includes('roles.json'), false);
  assert.equal(source.includes('lead-model'), false);

  const dir = mkdtempSync(join(tmpdir(), 'pstack-models-empty-'));
  try {
    const empty = join(dir, 'empty-models.md');
    writeFileSync(empty, '');
    assert.throws(() => readStartModel(empty), (err: unknown) => {
      const msg = String((err as Error)?.message ?? err);
      return msg.includes('build') && msg.includes(empty);
    });
    assert.throws(() => readCardStageModels(empty), (err: unknown) => {
      const msg = String((err as Error)?.message ?? err);
      return msg.includes('build') && msg.includes('babysit') && msg.includes('shipping') && msg.includes('shipping-verifier') && msg.includes(empty);
    });

    const missingVerifier = join(dir, 'no-verifier.md');
    writeFileSync(missingVerifier, 'build: prov/b\nbabysit: prov/bab\nshipping: prov/s\n');
    assert.throws(() => readCardStageModels(missingVerifier), (err: unknown) => {
      const msg = String((err as Error)?.message ?? err);
      return msg.includes('shipping-verifier') && msg.includes(missingVerifier);
    });

    const nonexistent = join(dir, 'does-not-exist.md');
    assert.throws(() => readCardStageModels(nonexistent), (err: unknown) => {
      const msg = String((err as Error)?.message ?? err);
      return msg.includes(nonexistent);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
