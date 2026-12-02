import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkRoleModels } from './check-role-models.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeCleanTempRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'check-role-models-'));
  mkdirSync(join(root, 'dashboard', 'lib'), { recursive: true });
  mkdirSync(join(root, 'dashboard', 'config'), { recursive: true });
  mkdirSync(join(root, 'machine'), { recursive: true });
  writeFileSync(
    join(root, 'dashboard', 'lib', 'model-settings.ts'),
    'export function pstackModelsFile() { return process.env.PSTACK_MODELS_FILE || "pstack-models.md"; }\n',
  );
  return root;
}

test('passes on the repository as committed', () => {
  assert.deepEqual(checkRoleModels(REPO_ROOT), []);
});

test('catches a planted second code file reading pstack-models.md or PSTACK_MODELS_FILE', () => {
  const root = makeCleanTempRepo();
  try {
    writeFileSync(
      join(root, 'machine', 'second-reader.ts'),
      'export const file = process.env.PSTACK_MODELS_FILE || "/home/ubuntu/.agents/pstack-models.md";\n',
    );
    const failures = checkRoleModels(root);
    assert.equal(failures.some(f => f.includes('machine/second-reader.ts')), true, `expected failure naming second-reader.ts, got: ${failures.join('; ')}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('catches a planted hardcoded model pick in code or config', () => {
  const root = makeCleanTempRepo();
  try {
    writeFileSync(join(root, 'machine', 'picked.ts'), 'export const MODEL = "openai/gpt-6.1-sol";\n');
    writeFileSync(join(root, 'dashboard', 'config', 'extra.json'), JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash' }));
    const failures = checkRoleModels(root);
    assert.equal(failures.some(f => f.includes('machine/picked.ts')), true);
    assert.equal(failures.some(f => f.includes('dashboard/config/extra.json')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('catches retired roles.json or defaults.json', () => {
  const root = makeCleanTempRepo();
  try {
    writeFileSync(join(root, 'dashboard', 'config', 'roles.json'), '{}');
    writeFileSync(join(root, 'dashboard', 'config', 'defaults.json'), '{}');
    const failures = checkRoleModels(root);
    assert.equal(failures.some(f => f.includes('roles.json')), true);
    assert.equal(failures.some(f => f.includes('defaults.json')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
