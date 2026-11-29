#!/usr/bin/env node
// The language rule: every code file a pull request adds or changes is TypeScript, and that
// TypeScript passes a strict type check and oxlint. Markdown, data, image and style files sit
// outside the rule. Run locally with `npm run check:language`; CI sets LANGUAGE_RULE_BASE to the
// pull request's base commit.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';

const CODE_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.sh', '.bash', '.py', '.rb', '.go', '.rs']);
const TYPESCRIPT_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);

type Change = { status: string; path: string };

const git = (...args: string[]): string => execFileSync('git', args, { encoding: 'utf8' });

const resolveBase = (): string => {
  const configured = process.env.LANGUAGE_RULE_BASE;
  if (configured) return configured;
  return git('merge-base', 'origin/main', 'HEAD').trim();
};

const changes = (base: string): Change[] => {
  const output = git('diff', '--name-status', '-M', base);
  const parsed: Change[] = [];
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const fields = line.split('\t');
    const status = fields[0] ?? '';
    if (status.startsWith('D')) continue;
    // A rename or copy reports `R100 old new`; only the destination is a file this PR has.
    const path = status.startsWith('R') || status.startsWith('C') ? fields[2] : fields[1];
    if (path) parsed.push({ status, path });
  }
  return parsed;
};

const root = process.cwd();
const base = resolveBase();
const changed = changes(base);
const code = changed.filter(change => CODE_EXTENSIONS.has(extname(change.path)));
const wrongLanguage = code.filter(change => !TYPESCRIPT_EXTENSIONS.has(extname(change.path)));
const typescript = code.filter(change => TYPESCRIPT_EXTENSIONS.has(extname(change.path)));

console.log(`language rule: ${changed.length} changed file(s) against ${base.slice(0, 12)}`);
console.log(`code files: ${code.length}; TypeScript: ${typescript.length}`);

if (wrongLanguage.length > 0) {
  console.error('These code files are not TypeScript. Rewrite them as TypeScript:');
  for (const change of wrongLanguage) console.error(`  ${change.status}\t${change.path}`);
  process.exitCode = 1;
}

if (typescript.length > 0) {
  const directory = mkdtempSync(join(tmpdir(), 'language-rule-'));
  try {
    const config = join(directory, 'tsconfig.json');
    writeFileSync(
      config,
      JSON.stringify({
        extends: join(root, 'tsconfig.json'),
        compilerOptions: { typeRoots: [join(root, 'node_modules', '@types')] },
        include: [],
        files: typescript.map(change => resolve(root, change.path)),
      }),
    );
    console.log(`strict type check: ${typescript.length} file(s)`);
    execFileSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', config], { stdio: 'inherit' });
    console.log(`oxlint: ${typescript.length} file(s)`);
    execFileSync(join(root, 'node_modules', '.bin', 'oxlint'), ['--config', join(root, '.oxlintrc.json'), '-D', 'correctness', ...typescript.map(change => change.path)], {
      stdio: 'inherit',
    });
  } catch {
    process.exitCode = 1;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.exitCode) {
  console.error('language rule failed');
} else {
  console.log('language rule passed');
}
