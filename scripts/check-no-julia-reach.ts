#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE_EXTENSIONS = new Set([
  '.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx',
  '.json', '.yml', '.yaml', '.sh', '.conf', '.env',
]);

const SKIP_FILES = new Set([
  'pnpm-lock.yaml',
  'dashboard/pnpm-lock.yaml',
  'machine/repos.json',
  'scripts/check-no-julia-reach.ts',
  'scripts/check-no-julia-reach.test.ts',
]);

const SKIP_PREFIXES = [
  'docs/',
  'graphify-out/',
];

const REACH_PATTERNS = [
  { label: 'julia-next GitHub repository reference', pattern: /\btoddwyder\/julia-next\b|\bjulia-next\.git\b/i },
  { label: 'julia-next local checkout path', pattern: /\/julia-next\b|(?:\.\.\/)+julia(?!-agents\b)[\w-]*/i },
  { label: 'OVH Julia checkout reference', pattern: /\/home\/ubuntu\/julia-(?:flow-repo|builder|dashboard|mastra)\b/i },
];

// A relative import reaches Julia only if it climbs out of this repository on
// its way to an `app` or `lib` folder. `dashboard/app/page.jsx` importing
// `../lib/` stays inside the dashboard, so it is not a reach. The same import
// from a file one folder deep would climb past the root and is.
const APP_LIB_IMPORT = /(?:\.\.\/)+(?:app|lib)\//;

function climbsOutOfRepo(file: string, specifier: string): boolean {
  const climb = (specifier.match(/(?:\.\.\/)+/)?.[0].match(/\.\./g) ?? []).length;
  const depth = file.split('/').length - 1;
  return climb > depth;
}

function relativeSpecifiers(line: string): string[] {
  const specifiers: string[] = [];
  for (const [, specifier] of line.matchAll(/['"]((?:\.\.\/)[^'"]*)['"]/g)) specifiers.push(specifier);
  return specifiers;
}

export function relativeReach(file: string, line: string): string | null {
  for (const specifier of relativeSpecifiers(line)) {
    if (APP_LIB_IMPORT.test(specifier) && climbsOutOfRepo(file, specifier)) return specifier;
  }
  return null;
}

// `import { x } from '../julia-runner-app.mjs'` names a file in this repository, and the checkout
// pattern below cannot tell that from `../julia-next/...`. Blanking the specifiers that name files
// sitting in this checkout lets the pattern see only paths that really leave it.
function maskRepositoryImports(root: string, file: string, line: string): string {
  let masked = line;
  for (const specifier of relativeSpecifiers(line)) {
    if (!namesFileInCheckout(root, file, specifier)) continue;
    masked = masked.split(`'${specifier}'`).join(`'${' '.repeat(specifier.length)}'`);
    masked = masked.split(`"${specifier}"`).join(`"${' '.repeat(specifier.length)}"`);
  }
  return masked;
}

// The patterns are a guess at what a path into another repository looks like, and one of this
// repository's own files is called `julia-runner-app.mjs`. A relative path that lands on a file in
// this checkout is not a reach into another one, whatever the folder it names is called; a path that
// climbs out or lands on nothing still is.
function namesFileInCheckout(root: string, file: string, specifier: string): boolean {
  if (!specifier.startsWith('..')) return false;
  const destination = relative(root, resolve(root, dirname(file), specifier));
  if (destination === '' || destination.startsWith('..')) return false;
  return existsSync(join(root, destination));
}

function listFiles(root: string): string[] {
  try {
    const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      encoding: 'utf8',
    });
    return out.split('\0').filter(Boolean);
  } catch {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else files.push(relative(root, full).replaceAll('\\', '/'));
      }
    };
    walk(root);
    return files;
  }
}

export function checkNoJuliaReach(root: string = process.cwd()): string[] {
  const failures: string[] = [];
  for (const file of listFiles(root)) {
    if (SKIP_FILES.has(file)) continue;
    if (SKIP_PREFIXES.some(prefix => file.startsWith(prefix))) continue;
    if (!CODE_EXTENSIONS.has(extname(file))) continue;
    const full = join(root, file);
    if (!existsSync(full)) continue;
    const lines = readFileSync(full, 'utf8').split(/\r?\n/);
    for (const [index, rawLine] of lines.entries()) {
      const line = maskRepositoryImports(root, file, rawLine.replace(/https:\/\/linear\.app\/julia-next[^\s'"`]*/gi, ''));
      for (const { label, pattern } of REACH_PATTERNS) {
        const match = line.match(pattern);
        if (match) {
          failures.push(`${file}:${index + 1}: ${label} (${match[0]})`);
        }
      }
      const reach = relativeReach(file, line);
      if (reach) {
        failures.push(`${file}:${index + 1}: relative import past the repository root into Julia app/lib (${reach})`);
      }
    }
  }
  return failures;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = checkNoJuliaReach(resolve(process.argv[2] ?? '.'));
  if (failures.length) {
    console.error(`Julia repository reach check failed:\n${failures.join('\n')}`);
    process.exitCode = 1;
  } else {
    console.log('No reach into Julia repository found.');
  }
}
