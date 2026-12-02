import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  LEAD_DEFAULT_MODEL,
  VERIFIER_DEFAULT_MODEL,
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
    'Shipping verifier: openai/gpt-6.1-sol',
    'shipping: commandcode/deepseek/deepseek-v4.1-flash',
  ].join('\n'));
  assert.equal(parsed.get('feature'), 'prov/m-feat');
  assert.equal(parsed.get('refactoring'), 'prov/m-feat');
  assert.equal(parsed.get('shipping-verifier'), 'openai/gpt-6.1-sol');
  assert.equal(parsed.get('shipping'), 'commandcode/deepseek/deepseek-v4.1-flash');
});

test('readStartModel and readCardStageModels read stages and verifier from pstack-models.md', () => {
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
    assert.deepEqual(readCardStageModels('fallback', file), {
      build: 'prov/build-a',
      babysit: 'prov/babysit-a',
      shipping: 'prov/shipping-a',
      verifier: 'prov/verifier-a',
    });

    writeFileSync(file, [
      'build: prov/build-a',
      'babysit: inherit-parent',
      'shipping: auto',
      'shipping-verifier: prov/verifier-b',
    ].join('\n'));
    assert.equal(readStageModel('shipping-verifier', 'fallback', file), 'prov/verifier-b');
    assert.equal(readCardStageModels('fallback', file).verifier, 'prov/verifier-b');
    assert.equal(readCardStageModels('fallback', file).babysit, 'prov/build-a');
    assert.equal(readCardStageModels('fallback', file).shipping, 'prov/build-a');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing pstack-models.md falls back to default constants without reading roles.json or lead-model', () => {
  const source = readFileSync(new URL('./model-settings.ts', import.meta.url), 'utf8');
  assert.equal(source.includes('roles.json'), false);
  assert.equal(source.includes('lead-model'), false);
  assert.equal(readStartModel('/nonexistent/pstack-models.md'), LEAD_DEFAULT_MODEL);
  assert.equal(readCardStageModels(LEAD_DEFAULT_MODEL, '/nonexistent/pstack-models.md').verifier, VERIFIER_DEFAULT_MODEL);
});
