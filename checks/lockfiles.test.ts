import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { checkLockfiles } from './lockfiles.ts';

const repoRoot = join(import.meta.dirname, '..');
const cli = join(import.meta.dirname, 'lockfiles.ts');

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'lockfiles-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, content: string) => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  return { root, write };
}

test('every dependency owner in this repository records its resolution in pnpm-lock.yaml', () => {
  assert.deepEqual(checkLockfiles(repoRoot), []);
});

test('a planted package-lock.json fails and the command exits 1', t => {
  const f = fixture(t);
  f.write('package.json', '{"name":"repo"}\n');
  f.write('pnpm-lock.yaml', 'lockfileVersion: 9\n');
  f.write('dashboard/package.json', '{"name":"app"}\n');
  f.write('dashboard/pnpm-lock.yaml', 'lockfileVersion: 9\n');
  assert.deepEqual(checkLockfiles(f.root), []);

  f.write('dashboard/package-lock.json', '{"lockfileVersion":3}\n');
  const findings = checkLockfiles(f.root);
  const text = findings.map(finding => `${finding.path}: ${finding.message}`).join('\n');
  assert.equal(findings.length, 1);
  assert.ok(text.includes('dashboard/package-lock.json'), text);
  assert.ok(text.includes('installs with pnpm'), text);

  const result = spawnSync(process.execPath, [cli], { cwd: f.root, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('dashboard/package-lock.json'), result.stderr);
});

test('a Yarn lockfile is refused as well', t => {
  const f = fixture(t);
  f.write('package.json', '{"name":"repo"}\n');
  f.write('pnpm-lock.yaml', 'lockfileVersion: 9\n');
  f.write('yarn.lock', '# yarn\n');
  const findings = checkLockfiles(f.root);
  assert.equal(findings.length, 1);
  assert.ok(findings[0].path === 'yarn.lock', findings[0].path);
});

test('a dependency owner without pnpm-lock.yaml fails', t => {
  const f = fixture(t);
  f.write('package.json', '{"name":"repo"}\n');
  f.write('pnpm-lock.yaml', 'lockfileVersion: 9\n');
  f.write('ops/tool/package.json', '{"name":"tool"}\n');
  const findings = checkLockfiles(f.root);
  assert.equal(findings.length, 1);
  assert.ok(findings[0].path === 'ops/tool/package.json', findings[0].path);
  assert.ok(findings[0].message.includes('no pnpm-lock.yaml'), findings[0].message);
});

test('node_modules is not read', t => {
  const f = fixture(t);
  f.write('package.json', '{"name":"repo"}\n');
  f.write('pnpm-lock.yaml', 'lockfileVersion: 9\n');
  f.write('node_modules/some-package/package.json', '{"name":"some-package"}\n');
  f.write('node_modules/some-package/package-lock.json', '{}\n');
  assert.deepEqual(checkLockfiles(f.root), []);
});
