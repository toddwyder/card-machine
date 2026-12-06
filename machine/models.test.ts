import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  admitModelsFile,
  admitModelsText,
  modelIdOf,
  parsePstackModels,
  providerOf,
  pstackModelsFile,
  readRoleModel,
  resolveRoleModel,
  RUNTIME_NAMES,
  runtimeNamesFor,
  spanMatchesLine,
} from './models.ts';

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

// Placeholder ids only: these tests must never name a model, because the model lives in
// Todd's file and nowhere else.
const SEPARATE_ROLES = [
  '# defaults: 3',
  'feature, refactoring: commandcode/m-build',
  'bug-fix: anthropic/m-bug',
  'judgment and prose: openai/m-root',
  'swarm workers: anthropic/m-verif',
  'arena cross-judge pool: google/m-judge',
].join('\n');

test('admission accepts a good file on each of the four providers', () => {
  const good = admitModelsText(SEPARATE_ROLES);
  assert.deepEqual(good.refusals, []);
  assert.deepEqual(good.notes, []);
  assert.equal(good.accepted, true);

  for (const provider of ['openai', 'anthropic', 'commandcode', 'google', 'gemini']) {
    const text = `${SEPARATE_ROLES}\ntrail review: ${provider}/m-seat`;
    const result = admitModelsText(text);
    assert.deepEqual(result.refusals, [], `${provider} on a text-only seat is allowed`);
  }
});

test('admission refuses a provider the machine may not use', () => {
  const result = admitModelsText(`${SEPARATE_ROLES}\ntrail review: someagent/m-seat`);
  assert.equal(result.accepted, false);
  assert.equal(result.refusals.length, 1);
  assert.ok(result.refusals[0].includes('four providers'));
  assert.ok(result.refusals[0].includes('someagent/m-seat'));
});

test('admission refuses a provider with no model after it', () => {
  const result = admitModelsText(`${SEPARATE_ROLES}\ntrail review: google/`);
  assert.equal(result.accepted, false);
  assert.ok(result.refusals.some((r) => r.includes('names a provider and no model')));
});

test('admission refuses a builder line equal to the verifier line', () => {
  const text = SEPARATE_ROLES.replace('bug-fix: anthropic/m-bug', 'bug-fix: anthropic/m-verif');
  const result = admitModelsText(text);
  assert.equal(result.accepted, false);
  assert.ok(result.refusals.some((r) => r.includes('"bug-fix"') && r.includes('"swarm workers"')));
});

test('admission accepts the root line equal to a builder line', () => {
  // Todd's 4 Dec 22:53 decision: Root runs on the builders' DeepSeek line until the machine
  // works. The file the box runs on is exactly this shape, so refusing it would refuse the
  // box. The verifier separation below is the one that still has to hold.
  const text = SEPARATE_ROLES.replace('judgment and prose: openai/m-root', 'judgment and prose: commandcode/m-build');
  const result = admitModelsText(text);
  assert.deepEqual(result.refusals, []);
  assert.equal(result.accepted, true);
});

test('admission refuses Gemini on every seat that runs inside Mastra', () => {
  for (const seat of [
    'judgment and prose',
    'feature',
    'bug-fix',
    'swarm workers',
    'arena runners',
    'interrogate reviewers',
  ]) {
    const result = admitModelsText(`${SEPARATE_ROLES}\n${seat}: google/m-gemini`);
    assert.equal(result.accepted, false, `${seat} may not hold a Gemini line`);
    assert.ok(result.refusals.some((r) => r.includes('text-only seat')));
  }
});

test('admission notes an inherited line and an older file, and neither is a refusal', () => {
  const text = [
    'feature, refactoring: commandcode/m-build',
    'judgment and prose: openai/m-root',
    'swarm workers: anthropic/m-verif',
    'janitor: auto',
  ].join('\n');
  const result = admitModelsText(text);
  assert.equal(result.accepted, true);
  assert.ok(result.notes.some((note) => note.includes('"janitor"')));
  assert.ok(result.notes.some((note) => note.includes('# defaults: 3')));
});

test('admission refuses a missing models file', () => {
  const result = admitModelsFile('/tmp/pstack-models-does-not-exist-4f2.md');
  assert.equal(result.accepted, false);
  assert.ok(result.refusals[0].includes('/tmp/pstack-models-does-not-exist-4f2.md'));
});

test('the provider map reads the provider and model out of a line', () => {
  assert.equal(providerOf('openai/m-x')?.id, 'openai');
  assert.equal(providerOf('OpenAI/m-x')?.id, 'openai');
  assert.equal(providerOf('google/m-x')?.gemini, true);
  assert.equal(providerOf('gemini/m-x')?.gemini, true);
  // Antigravity's own ids carry no provider, so a bare `gemini-…` line is Gemini's.
  assert.equal(providerOf('gemini-4-neon-seat')?.gemini, true);
  assert.equal(modelIdOf('gemini-4-neon-seat'), 'gemini-4-neon-seat');
  assert.equal(providerOf('m-x'), null);
  assert.equal(providerOf('/m-x'), null);
  assert.equal(modelIdOf('commandcode/moonshotai/m-x'), 'moonshotai/m-x');
});

test('admission takes a bare Gemini id on a text-only seat and refuses it elsewhere', () => {
  const seat = admitModelsText(`${SEPARATE_ROLES}\nreview panels: gemini-4-neon-seat`);
  assert.deepEqual(seat.refusals, []);

  const refused = admitModelsText(`${SEPARATE_ROLES}\nbug-fix: gemini-4-neon-seat`);
  assert.equal(refused.accepted, false);
  assert.ok(refused.refusals.some((r) => r.includes('text-only seat')));
});

test('a span matches only the runtime provider names measuring finds, and the exact model', () => {
  const line = 'commandcode/deepseek-family/m-build';
  assert.deepEqual(runtimeNamesFor(line), RUNTIME_NAMES.commandcode);
  assert.equal(spanMatchesLine({ provider: 'commandcode.chat', model: 'deepseek-family/m-build' }, line), true);
  assert.equal(spanMatchesLine({ provider: 'commandcode', model: 'deepseek-family/m-build' }, line), false);
  assert.equal(spanMatchesLine({ provider: 'commandcode.chat', model: 'deepseek-family/m-build-v2' }, line), false);
  assert.equal(spanMatchesLine({ provider: 'commandcode.chat', model: null }, line), false);
  assert.equal(spanMatchesLine({ provider: null, model: 'deepseek-family/m-build' }, line), false);

  assert.equal(spanMatchesLine({ provider: 'openai.responses', model: 'm-root' }, 'openai/m-root'), true);
  assert.equal(spanMatchesLine({ provider: 'openai', model: 'm-root' }, 'openai/m-root'), true);
  assert.equal(spanMatchesLine({ provider: 'anthropic.messages', model: 'm-verif' }, 'anthropic/m-verif'), true);

  // Gemini never records a span, so no span can match a Gemini line.
  assert.deepEqual(runtimeNamesFor('google/m-seat'), []);
  assert.equal(spanMatchesLine({ provider: 'google', model: 'm-seat' }, 'google/m-seat'), false);
});
