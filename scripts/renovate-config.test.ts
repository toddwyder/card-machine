import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = join(import.meta.dirname, '..');
const workflowsDir = join(root, '.github/workflows');
const workflowFiles = readdirSync(workflowsDir)
  .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  .sort();

const PINNED_ACTION_RE = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)?@[0-9a-f]{40}\s+#\s*v\d+\.\d+\.\d+\s*$/;

function assertPinnedActions(workflowText: string, workflowName: string) {
  const usesLines = [...workflowText.matchAll(/^\s*(?:-\s*)?uses:\s*(.+)$/gm)];
  for (const [, target] of usesLines) {
    assert.match(
      target.trim(),
      PINNED_ACTION_RE,
      `${workflowName} has unpinned or untagged Action reference: ${target.trim()}`,
    );
  }
}

function assertUsesNvmrc(workflowText: string, workflowName: string) {
  assert.doesNotMatch(
    workflowText,
    /^\s*node-version\s*:/m,
    `${workflowName} must not set a literal node-version; use node-version-file: .nvmrc`,
  );
  if (workflowText.includes('actions/setup-node')) {
    assert.match(
      workflowText,
      /^\s*node-version-file:\s*\.nvmrc\s*$/m,
      `${workflowName} must configure actions/setup-node with node-version-file: .nvmrc`,
    );
  }
}

test('every workflow Action reference is pinned to a full commit SHA with a version comment', () => {
  for (const name of workflowFiles) {
    assertPinnedActions(readFileSync(join(workflowsDir, name), 'utf8'), name);
  }
});

test('every workflow uses node-version-file: .nvmrc instead of a literal node-version', () => {
  const nvmrc = readFileSync(join(root, '.nvmrc'), 'utf8').trim();
  assert.match(nvmrc, /^\d+\.\d+\.\d+$/, '.nvmrc must pin a concrete Node.js version');
  for (const name of workflowFiles) {
    assertUsesNvmrc(readFileSync(join(workflowsDir, name), 'utf8'), name);
  }
});

test('planted violation: unpinned tag or short SHA fails assertPinnedActions', () => {
  assert.doesNotThrow(() => assertPinnedActions('steps:\n  - run: npm ci --include=dev\n', 'no-actions.yml'));
  assert.throws(
    () => assertPinnedActions('steps:\n  - uses: actions/checkout@v4\n', 'planted-tag.yml'),
    /unpinned or untagged Action reference/,
  );
  assert.throws(
    () => assertPinnedActions('steps:\n  - uses: actions/checkout@3d3c42e # v7.0.1\n', 'planted-short-sha.yml'),
    /unpinned or untagged Action reference/,
  );
});

test('planted violation: literal node-version fails assertUsesNvmrc', () => {
  assert.throws(
    () =>
      assertUsesNvmrc(
        'steps:\n  - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0\n    with:\n      node-version: 24.14.1\n',
        'planted-node-version.yml',
      ),
    /must not set a literal node-version/,
  );
});
