import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { CODEOWNERS_FILE, ROOT_ENTRIES, SEAL_ENTRIES, checkSealDelivery, checkTrustRoot, closureOf, covers, ownersOf } from './trust-root.ts';

const repoRoot = join(import.meta.dirname, '..');
const cli = join(import.meta.dirname, 'trust-root.ts');

const CODEOWNERS = ROOT_ENTRIES.map(entry => `/${entry.path} @toddwyder`).join('\n');

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'trust-root-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, content: string) => {
    mkdirSync(join(root, dirname(file)), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  // A tree that satisfies the check: the declared entries, one helper one of them imports, and the
  // proxy unit's privileged line naming the installed tool the loader installs.
  const writeAll = (options: { codeowners?: string; helper?: string; unit?: string; scripts?: string } = {}) => {
    write(CODEOWNERS_FILE, options.codeowners ?? `${CODEOWNERS}\n/scripts/server/helpers/ @toddwyder`);
    write('scripts/server/helpers/keys.ts', options.helper ?? 'export const KEYS = 1;\n');
    for (const entry of ROOT_ENTRIES) {
      write(entry.path, `import { KEYS } from './helpers/keys.ts';\nexport const VALUE = KEYS;\n`);
    }
    write(
      `scripts/server/units/card-machine-mastra.service`,
      options.unit ??
        `[Service]
ExecStartPre=-+/usr/local/bin/node /srv/card-machine/current/scripts/server/install-tool.ts
`,
    );
    write(
      'package.json',
      options.scripts ??
        JSON.stringify({ scripts: { 'server:provision': 'node scripts/server/provision-host.ts' } }, null, 2),
    );
  };
  return { root, write, writeAll };
}

test('a CODEOWNERS line covers a file, a directory and a star prefix the way GitHub does', () => {
  assert.equal(covers('/CODEOWNERS', 'CODEOWNERS'), true);
  assert.equal(covers('/scripts/server/', 'scripts/server/host.ts'), true);
  assert.equal(covers('/scripts/server/', 'scripts/server/units/card-machine-mastra.service'), true);
  assert.equal(covers('/scripts/server/', 'scripts/serve/host.ts'), false);
  assert.equal(covers('/scripts/server/sudoers*', 'scripts/server/sudoers-card'), true);
  assert.equal(covers('/scripts/check-no-regex.ts', 'scripts/check-no-regex.ts'), true);
  assert.equal(covers('/scripts/check-no-regex.ts', 'scripts/check-no-regex.test.ts'), false);
});

test('the last matching CODEOWNERS line decides, and comments are ignored', () => {
  const text = `# the trust root
/scripts/ @toddwyder
/scripts/server/units/ @someone
`;
  assert.deepEqual(ownersOf(text, 'scripts/server/host.ts'), ['@toddwyder']);
  assert.deepEqual(ownersOf(text, 'scripts/server/units/card-machine-mastra.service'), ['@someone']);
  assert.deepEqual(ownersOf(text, 'machine/verdict.ts'), []);
});

test('the import closure follows relatives and ignores packages', (t) => {
  const { root, write } = fixture(t);
  write('scripts/a.ts', `import { b } from './b.ts';\nimport { c } from './c';\nimport { join } from 'node:path';\nimport type { T } from './types.d.ts';\n`);
  write('scripts/b.ts', `export const b = 1;\n`);
  write('scripts/c.ts', `export const c = 1;\n`);
  write('scripts/types.d.ts', `export type T = 1;\n`);
  assert.deepEqual(closureOf(root, 'scripts/a.ts'), ['scripts/a.ts', 'scripts/b.ts', 'scripts/c.ts', 'scripts/types.d.ts']);
});

test('a tree where every file root reaches is gated passes', (t) => {
  const { root, writeAll } = fixture(t);
  writeAll();
  assert.deepEqual(checkTrustRoot(root), []);
});

test('a gated entry point that imports an ungated helper is refused', (t) => {
  const { root, writeAll } = fixture(t);
  writeAll({ codeowners: CODEOWNERS });
  const findings = checkTrustRoot(root);
  assert.equal(findings.length, ROOT_ENTRIES.length);
  for (const finding of findings) {
    assert.equal(finding.path, 'scripts/server/helpers/keys.ts');
    assert.ok(finding.message.includes('CODEOWNERS does not name @toddwyder'), finding.message);
  }
});

test('a declared entry point missing from the tree is refused', (t) => {
  const { root, writeAll } = fixture(t);
  writeAll();
  rmSync(join(root, 'scripts/server/doctor.ts'));
  const findings = checkTrustRoot(root);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, 'scripts/server/doctor.ts');
});

test('a privileged unit line naming an undeclared root entry is refused', (t) => {
  const { root, writeAll } = fixture(t);
  writeAll({
    unit: `[Service]
ExecStartPre=-+/usr/local/bin/node /srv/card-machine/current/scripts/server/something-else.ts
`,
  });
  const findings = checkTrustRoot(root);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, 'scripts/server/units/card-machine-mastra.service');
  assert.ok(findings[0]!.message.includes('scripts/server/something-else.ts'), findings[0]!.message);
});

test('a privileged unit line naming a file that is not there is still refused', (t) => {
  const { root, writeAll } = fixture(t);
  writeAll({
    unit: `[Service]
ExecStart=+/usr/local/bin/node /srv/card-machine/current/scripts/server/ghost.ts
`,
  });
  // The path is declared even though the file is missing: a privileged line is the statement that
  // root runs it, so it is refused for being undeclared rather than passed over for its typo.
  assert.equal(checkTrustRoot(root).length, 1);
  assert.equal(checkTrustRoot(root)[0]!.path, 'scripts/server/units/card-machine-mastra.service');
});

test('a server script that is not a declared entry point is refused', (t) => {
  const { root, writeAll } = fixture(t);
  writeAll({
    scripts: JSON.stringify({
      scripts: {
        'server:provision': 'node scripts/server/provision-host.ts',
        'server:sweep': 'node scripts/server/sweep.ts',
      },
    }),
  });
  const findings = checkTrustRoot(root);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, 'package.json');
  assert.ok(findings[0]!.message.includes('scripts/server/sweep.ts'), findings[0]!.message);
});

test('a repository with no CODEOWNERS is refused', (t) => {
  const { root, writeAll } = fixture(t);
  writeAll();
  rmSync(join(root, CODEOWNERS_FILE));
  assert.deepEqual(checkTrustRoot(root), [
    { path: CODEOWNERS_FILE, message: `there is no ${CODEOWNERS_FILE}, so nothing is gated; ${'every file root runs has to be covered by CODEOWNERS and declared in checks/trust-root.ts, so a change to it waits for the code owner'}` },
  ]);
});

test('the CLI exits 1 and names the file when a root entry is ungated', (t) => {
  const { root, writeAll } = fixture(t);
  writeAll({ codeowners: CODEOWNERS });
  const result = spawnSync(process.execPath, [cli], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('scripts/server/helpers/keys.ts'), result.stderr);
});

test('the checked-in tree passes its own check', () => {
  assert.deepEqual(checkTrustRoot(repoRoot), []);
});

const UP = '../'.repeat(3);

const SEAL_CODEOWNERS = `/dashboard/ @toddwyder
/package.json @toddwyder
/pnpm-lock.yaml @toddwyder
/pnpm-workspace.yaml @toddwyder
/.npmrc @toddwyder
/tsconfig.json @toddwyder
`;

function sealTree(t: { after: (fn: () => void) => void }, codeowners = SEAL_CODEOWNERS) {
  const { root, write } = fixture(t);
  write(CODEOWNERS_FILE, codeowners);
  write('dashboard/lib/base-path.mjs', "export const BASE_PATH = '/control';\n");
  write('dashboard/next.config.mjs', "import { BASE_PATH } from './lib/base-path.mjs';\nexport default { basePath: BASE_PATH };\n");
  write('dashboard/lib/seal/drop.ts', 'export const handle = 1;\n');
  for (const entry of SEAL_ENTRIES.filter(candidate => candidate.path.includes('/app/'))) {
    write(entry.path, `import { handle } from '${UP}lib/seal/drop.ts';\nexport const GET = handle;\n`);
  }
  return { root, write };
}

test('a sealing page whose files all wait for the code owner passes', t => {
  const { root } = sealTree(t);
  assert.deepEqual(checkSealDelivery(root), []);
});

test('a sealing route that imports a helper outside the gated directories is refused', t => {
  const { root, write } = sealTree(t, SEAL_CODEOWNERS + '/dashboard/lib/shared.ts\n');
  write('dashboard/app/api/seal/route.ts', `import { helper } from '${UP}lib/shared.ts';\nexport const POST = helper;\n`);
  write('dashboard/lib/shared.ts', 'export const helper = 1;\n');
  const findings = checkSealDelivery(root);
  assert.deepEqual(findings.map(finding => finding.path), ['dashboard/lib/shared.ts']);
  assert.ok(findings[0]!.message.includes('dashboard/app/api/seal/route.ts'), findings[0]!.message);
});

test('an ungated file that writes the drop directory or reads the published key is refused', t => {
  const { root, write } = sealTree(t, SEAL_CODEOWNERS + '/dashboard/app/other/\n/dashboard/lib/state.ts\n');
  write('dashboard/app/other/route.ts', "export const DIRECTORY = '/srv/card-machine/sealed';\n");
  write('dashboard/lib/state.ts', "export const FILE = '/srv/card-machine/secret-zero-public.json';\n");
  assert.deepEqual(checkSealDelivery(root).map(finding => finding.path), ['dashboard/app/other/route.ts', 'dashboard/lib/state.ts']);
});

test('a file that could stand in front of the page is refused when CODEOWNERS leaves it out', t => {
  const { root } = sealTree(t, SEAL_CODEOWNERS + '/dashboard/proxy.ts\n/dashboard/public/\n');
  assert.deepEqual(checkSealDelivery(root).map(finding => finding.path), ['dashboard/proxy.ts', 'dashboard/public/seal']);
});

test('a missing sealing route and a new ungated file in its directory are both refused', t => {
  const { root } = sealTree(t);
  rmSync(join(root, 'dashboard/app/seal/route.ts'));
  assert.deepEqual(checkSealDelivery(root).map(finding => finding.path), ['dashboard/app/seal/route.ts']);
  const loose = sealTree(t, SEAL_CODEOWNERS + '/dashboard/lib/seal/\n');
  loose.write('dashboard/lib/seal/extra.ts', 'export const extra = 1;\n');
  const paths = checkSealDelivery(loose.root).map(finding => finding.path);
  assert.ok(paths.includes('dashboard/lib/seal/extra.ts'), paths.join());
});

test('the checked-in sealing page passes its own check', () => {
  assert.deepEqual(checkSealDelivery(repoRoot), []);
});

test('layouts, build configuration, manifests and dependency locks cannot escape the seal gate', t => {
  for (const path of ['dashboard/app/layout.tsx', 'dashboard/app/other/page.tsx', 'dashboard/instrumentation.ts', 'dashboard/tsconfig.json', 'dashboard/package.json', 'dashboard/pnpm-lock.yaml', 'package.json', 'pnpm-lock.yaml', '.npmrc']) {
    const { root, write } = sealTree(t, SEAL_CODEOWNERS + `/${path} @someone-else\n`);
    write(path, '{}');
    assert.ok(checkSealDelivery(root).some(finding => finding.path === path), path);
  }
});

test('a CODEOWNERS rule with no owners overrides an earlier owner', () => {
  assert.deepEqual(ownersOf('/dashboard/ @toddwyder\n/dashboard/package.json\n', 'dashboard/package.json'), []);
});


test('the CLI fails closed for an ungated dashboard dependency lock', t => {
  const { root, write, writeAll } = fixture(t);
  writeAll();
  const rootOwners = `${CODEOWNERS}\n/scripts/server/helpers/ @toddwyder\n`;
  for (const entry of SEAL_ENTRIES) write(entry.path, 'export const VALUE = 1;\n');
  write('dashboard/pnpm-lock.yaml', 'lockfileVersion: 9\n');
  write(CODEOWNERS_FILE, rootOwners + SEAL_CODEOWNERS);
  const clean = spawnSync(process.execPath, [cli], { cwd: root, encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stderr);
  write(CODEOWNERS_FILE, rootOwners + SEAL_CODEOWNERS + '/dashboard/pnpm-lock.yaml @someone-else\n');
  const refused = spawnSync(process.execPath, [cli], { cwd: root, encoding: 'utf8' });
  assert.equal(refused.status, 1, refused.stderr);
  assert.ok(refused.stderr.includes('dashboard/pnpm-lock.yaml'), refused.stderr);
});
