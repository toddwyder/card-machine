// One lockfile format per repository. pnpm reads one shared store on the server, so every
// dependency owner records its resolution in pnpm-lock.yaml and no npm or Yarn lockfile is left
// behind. Todd's 4 Dec decision: pnpm replaces npm in both repositories.
import { existsSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LOCKFILE_MESSAGE =
  'this repository installs with pnpm; keep pnpm-lock.yaml and delete the npm or Yarn lockfile';

const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', '.next', '.artifacts', 'coverage', '.turbo']);
const FOREIGN_LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock'];

interface Finding {
  path: string;
  message: string;
}

function normalise(root: string, path: string) {
  return relative(root, path).replaceAll('\\', '/');
}

function walk(root: string) {
  const files: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) visit(join(directory, entry.name));
      } else if (entry.isFile()) {
        files.push(join(directory, entry.name));
      }
    }
  };
  visit(root);
  return files.sort();
}

export function checkLockfiles(root = process.cwd()): Finding[] {
  const findings: Finding[] = [];
  const files = walk(root);
  for (const file of files) {
    const name = file.split('/').at(-1) ?? file;
    if (FOREIGN_LOCKFILES.includes(name)) findings.push({ path: normalise(root, file), message: `found ${name}; ${LOCKFILE_MESSAGE}` });
    if (name !== 'package.json') continue;
    const directory = file.slice(0, file.length - 'package.json'.length);
    if (!existsSync(join(directory, 'pnpm-lock.yaml'))) {
      findings.push({ path: normalise(root, file), message: `dependency owner has no pnpm-lock.yaml beside it; ${LOCKFILE_MESSAGE}` });
    }
  }
  return findings;
}

function main() {
  const findings = checkLockfiles();
  if (findings.length) {
    for (const finding of findings) console.error(`${finding.path}: ${finding.message}`);
    process.exitCode = 1;
    return;
  }
  console.log('Every dependency owner records its resolution in pnpm-lock.yaml and no npm or Yarn lockfile is left.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
