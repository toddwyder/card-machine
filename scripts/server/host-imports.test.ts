// host.ts is the deploy's entry and its top level awaits main(). A module it loads with import() that
// statically reaches host.ts waits for that await to finish, which it never does: node drains the event
// loop and exits 13 mid-deploy. break-glass.ts did this once, and every deploy after it died there.

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { it } from 'node:test';
import ts from 'typescript';

const HOST = join(import.meta.dirname, 'host.ts');

const parse = (file: string): ts.SourceFile => ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);

const isRelative = (specifier: string): boolean => specifier.startsWith('./') || specifier.startsWith('../');

const dynamicImportsOf = (file: string): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [specifier] = node.arguments;
      if (specifier && ts.isStringLiteral(specifier) && isRelative(specifier.text)) found.push(resolve(dirname(file), specifier.text));
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return found;
};

// What node loads before the module runs: every import and re-export that type stripping leaves in place.
const staticImportsOf = (file: string): string[] =>
  parse(file).statements.flatMap(statement => {
    if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly) return [statement.moduleSpecifier];
    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.moduleSpecifier) return [statement.moduleSpecifier];
    return [];
  })
    .filter(ts.isStringLiteral)
    .map(specifier => specifier.text)
    .filter(isRelative)
    .map(specifier => resolve(dirname(file), specifier));

const pathTo = (from: string, target: string): string[] | null => {
  const seen = new Set<string>();
  const walk = (file: string, path: string[]): string[] | null => {
    if (file === target) return path;
    if (seen.has(file)) return null;
    seen.add(file);
    for (const next of staticImportsOf(file)) {
      const found = walk(next, [...path, next]);
      if (found) return found;
    }
    return null;
  };
  return walk(from, [from]);
};

it('no module the deploy imports dynamically statically reaches host.ts', () => {
  const loaded = dynamicImportsOf(HOST);
  assert.ok(loaded.length > 0, 'host.ts imports nothing dynamically, so this test reads the wrong file');
  for (const module of loaded) {
    const path = pathTo(module, HOST)?.map(file => relative(import.meta.dirname, file));
    assert.equal(path, undefined, `host.ts awaits import() of ${path?.[0]}, which waits for host.ts itself: ${path?.join(' -> ')}`);
  }
});
