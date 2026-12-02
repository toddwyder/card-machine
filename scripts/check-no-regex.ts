#!/usr/bin/env node
// CI check: rejects a pull request that adds a regular expression.
// Reads TypeScript/JavaScript AST structure via the TypeScript compiler API and holds no regex itself.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const NO_REGEX_MESSAGE = 'No regex. Find another way.';

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

export type RegexFinding = {
  line: number;
  kind: 'literal' | 'constructor';
};

export type RegexViolation = {
  path: string;
  line: number;
  message: string;
};

export function findRegexNodes(sourceText: string, fileName = 'file.ts'): RegexFinding[] {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const findings: RegexFinding[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isRegularExpressionLiteral(node)) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      findings.push({ line: line + 1, kind: 'literal' });
    } else if (
      (ts.isNewExpression(node) || ts.isCallExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'RegExp'
    ) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      findings.push({ line: line + 1, kind: 'constructor' });
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return findings;
}

type DiffEntry = { status: string; oldPath: string; newPath: string };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

function resolveBase(cwd: string): string {
  const configured = process.env.NO_REGEX_BASE || process.env.LANGUAGE_RULE_BASE;
  if (configured) return configured;
  return git(cwd, 'merge-base', 'origin/main', 'HEAD').trim();
}

function listDiffEntries(cwd: string, base: string): DiffEntry[] {
  const output = git(cwd, 'diff', '--name-status', '-M', base);
  const entries: DiffEntry[] = [];
  for (const rawLine of output.replaceAll('\r', '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const fields = line.split('\t');
    const status = fields[0] ?? '';
    if (status.startsWith('D')) continue;
    if (status.startsWith('R') || status.startsWith('C')) {
      if (fields[1] && fields[2]) entries.push({ status, oldPath: fields[1], newPath: fields[2] });
    } else if (fields[1]) {
      entries.push({ status, oldPath: fields[1], newPath: fields[1] });
    }
  }
  return entries;
}

function readBaseFile(cwd: string, base: string, path: string): string | null {
  try {
    return execFileSync('git', ['-C', cwd, 'show', `${base}:${path}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

export function checkDiffForAddedRegex(root: string = process.cwd(), base: string = resolveBase(root)): RegexViolation[] {
  const violations: RegexViolation[] = [];
  for (const entry of listDiffEntries(root, base)) {
    if (!CODE_EXTENSIONS.has(extname(entry.newPath))) continue;
    const headText = readFileSync(join(root, entry.newPath), 'utf8');
    const headNodes = findRegexNodes(headText, entry.newPath);
    const baseText = entry.status.startsWith('A') ? null : readBaseFile(root, base, entry.oldPath);
    const baseCount = baseText === null ? 0 : findRegexNodes(baseText, entry.oldPath).length;
    if (headNodes.length > baseCount) {
      const added = headNodes.slice(baseCount);
      for (const finding of added) {
        violations.push({ path: entry.newPath, line: finding.line, message: NO_REGEX_MESSAGE });
      }
    }
  }
  return violations;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const base = resolveBase(root);
  const violations = checkDiffForAddedRegex(root, base);
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`${v.path}:${v.line}: ${v.message}`);
    }
    process.exitCode = 1;
  } else {
    console.log('no-regex check passed');
  }
}
