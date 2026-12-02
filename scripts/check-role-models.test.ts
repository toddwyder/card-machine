import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkRoleModels, REQUIRED_MODEL, SHIPPING_VERIFIER_MODEL } from './check-role-models.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function copyModelSettings(): string {
  const root = mkdtempSync(join(tmpdir(), 'check-role-models-'));
  mkdirSync(join(root, 'dashboard', 'lib'), { recursive: true });
  cpSync(join(REPO_ROOT, 'dashboard', 'lib', 'model-settings.ts'), join(root, 'dashboard', 'lib', 'model-settings.ts'));
  return root;
}

test('passes on the repository as committed', () => {
  assert.deepEqual(checkRoleModels(REPO_ROOT), []);
});

test('catches a wrong LEAD_DEFAULT_MODEL or VERIFIER_DEFAULT_MODEL', () => {
  const root = copyModelSettings();
  try {
    const file = join(root, 'dashboard', 'lib', 'model-settings.ts');
    const source = readFileSync(file, 'utf8');
    writeFileSync(file, source.replace(REQUIRED_MODEL, 'openai/gpt-5.4'));
    const leadFailures = checkRoleModels(root);
    assert.equal(leadFailures.length, 1);
    assert.equal(leadFailures[0].includes('LEAD_DEFAULT_MODEL'), true);

    writeFileSync(file, source.replace(SHIPPING_VERIFIER_MODEL, 'anthropic/claude-opus-5-5'));
    const verifierFailures = checkRoleModels(root);
    assert.equal(verifierFailures.length, 1);
    assert.equal(verifierFailures[0].includes('VERIFIER_DEFAULT_MODEL'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('catches a re-introduced roles.json or lead-model read', () => {
  const root = copyModelSettings();
  try {
    const file = join(root, 'dashboard', 'lib', 'model-settings.ts');
    const source = readFileSync(file, 'utf8');
    writeFileSync(file, `${source}\n// roles.json lead-model\n`);
    const failures = checkRoleModels(root);
    assert.equal(failures.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
