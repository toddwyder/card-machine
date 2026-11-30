#!/usr/bin/env node
// A JSX file the root tsconfig compiles needs React's types installed where
// that type check reads them. A machine that also installed the dashboard's own
// packages has them already, so the build passed by hand and failed in CI.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const JSX = /\.tsx$/;
const NEEDED = ['@types/react', '@types/react-dom'];

/** Names every React type package the root install lacks for the JSX in its program. */
export function checkRootJsxTypes(root: string): string[] {
  const tsconfig = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8')) as { include?: string[] };
  const jsx = (tsconfig.include ?? []).filter(entry => JSX.test(entry));
  if (jsx.length === 0) return [];
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const installed = { ...manifest.dependencies, ...manifest.devDependencies };
  return NEEDED.filter(name => !installed[name]).map(
    name =>
      `package.json: ${name} is missing, and tsconfig.json compiles ${jsx.join(', ')}. ` +
      `Put ${name} in devDependencies: the root type check reads React's types from the root install, ` +
      `and only a machine that also installed the dashboard's own packages passes without it.`,
  );
}

function main(): void {
  const failures = checkRootJsxTypes(process.cwd());
  for (const failure of failures) console.error(failure);
  if (failures.length > 0) {
    console.error('root jsx types: failed');
    process.exit(1);
  }
  console.log('root jsx types: the JSX the root tsconfig compiles has the types it needs.');
}

main();
