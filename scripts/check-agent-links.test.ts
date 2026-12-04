import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

const cli = join(import.meta.dirname, 'check-agent-links.ts');

interface Fixture {
  root: string;
  write: (file: string, content: string) => void;
  run: () => SpawnSyncReturns<string>;
}

function fixture(t: TestContext): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'agent-links-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const file of ['AGENTS.md', 'CLAUDE.md', 'CODING_STANDARDS.md']) writeFileSync(join(root, file), '# Work\n');
  const write = (file: string, content: string): void => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  const run = (): SpawnSyncReturns<string> => spawnSync(process.execPath, [cli, root], { encoding: 'utf8' });
  return { root, write, run };
}

test('agent entry points resolve their actual destinations', () => {
  const result = spawnSync(process.execPath, ['scripts/check-agent-links.ts'], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('missing learning directories and removed headings fail with the source line and repair', t => {
  const f = fixture(t);
  f.write('AGENTS.md', '# Work\nLearning tests under framework/.\n');
  f.write('CLAUDE.md', '[Build](AGENTS.md#building-and-reviewing)\n');
  let result = f.run();
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('AGENTS.md:2: framework/ does not exist; fix the reference'));
  assert.ok(result.stderr.includes('CLAUDE.md:1: AGENTS.md#building-and-reviewing has no matching heading'))
  mkdirSync(join(f.root, 'framework'));
  f.write('CLAUDE.md', '[Build](AGENTS.md#work)\n');
  result = f.run();
  assert.equal(result.status, 0, result.stderr);
});

test('relative links, duplicate headings and source paths are checked without treating external URLs or templates as local files', t => {
  const f = fixture(t);
  mkdirSync(join(f.root, 'docs'));
  f.write('docs/guide.md', '# A guide\n# A guide\n');
  f.write('AGENTS.md', '[Guide](docs/guide.md#a-guide-1)\nhttps://example.com/missing/\n`node_modules/next/dist/docs/`\n`docs/agents/<card>/`\n');
  assert.equal(f.run().status, 0);
  f.write('CODING_STANDARDS.md', 'Run `scripts/missing.mjs`.\n');
  assert.equal(f.run().status, 1);
  f.write('CODING_STANDARDS.md', '[Missing](docs/missing.md)\n');
  assert.equal(f.run().status, 1);
  rmSync(join(f.root, 'CLAUDE.md'));
  assert.ok(f.run().stderr.includes('CLAUDE.md:1: missing entry point'))
});

test('root file references and source files beyond JavaScript must exist', t => {
  const f = fixture(t);
  f.write('AGENTS.md', 'Domain words: [GLOSSARY.md](GLOSSARY.md).\nRun scripts/windows.ps1.\n');
  let result = f.run();
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('AGENTS.md:1: GLOSSARY.md does not exist'))
  assert.ok(result.stderr.includes('AGENTS.md:2: scripts/windows.ps1 does not exist'));
  f.write('AGENTS.md', 'A specific model lives in `~/.agents/pstack-models.md`.\n');
  assert.equal(f.run().status, 0, f.run().stderr);
  mkdirSync(join(f.root, 'scripts'));
  f.write('GLOSSARY.md', '# Domain\n');
  f.write('scripts/windows.ps1', '');
  f.write('AGENTS.md', 'Domain words: [GLOSSARY.md](GLOSSARY.md).\nRun scripts/windows.ps1.\n');
  result = f.run();
  assert.equal(result.status, 0, result.stderr);
});

test('skill instructions cannot point agents at missing files regardless of phrasing', t => {
  const f = fixture(t);
  f.write('.agents/skills/recovery/SKILL.md', 'Review guidance is in `.agents/skills/code-review/SKILL.md`.\n');
  f.write('.claude/skills/review/SKILL.md', 'Use `.claude/skills/missing/SKILL.md` and [the local guide](./references/missing.md).\n');
  const result = f.run();
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('.agents/skills/recovery/SKILL.md:1: .agents/skills/code-review/SKILL.md does not exist'));
  assert.ok(result.stderr.includes('.claude/skills/review/SKILL.md:1: .claude/skills/missing/SKILL.md does not exist'));
  assert.ok(result.stderr.includes('.claude/skills/review/SKILL.md:1: ./references/missing.md does not exist'));
});

test('a skill may point at a repository-root script or its own script', t => {
  const f = fixture(t);
  mkdirSync(join(f.root, 'scripts'), { recursive: true });
  mkdirSync(join(f.root, '.claude/skills/review/scripts'), { recursive: true });
  f.write('scripts/check.mjs', '');
  f.write('.claude/skills/review/scripts/local.mjs', '');
  f.write('.claude/skills/review/SKILL.md', 'Run `node scripts/check.mjs` or `node scripts/local.mjs`.\n');
  assert.equal(f.run().status, 0);
  f.write('.claude/skills/review/SKILL.md', 'Run `node scripts/missing.mjs`.\n');
  assert.ok(f.run().stderr.includes('does not exist; fix the reference or restore .claude/skills/review/scripts/missing.mjs or scripts/missing.mjs'));
});
