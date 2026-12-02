#!/usr/bin/env node
// CI check: rejects a pull request that adds or replaces a regular expression.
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
  signature: string;
};

export type RegexViolation = {
  path: string;
  line: number;
  message: string;
};

function collapseWhitespace(text: string): string {
  let out = '';
  let inSpace = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const isWs = ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
    if (isWs) {
      if (!inSpace && out.length > 0) {
        out += ' ';
        inSpace = true;
      }
    } else {
      out += ch;
      inSpace = false;
    }
  }
  return out.trim();
}

function isRegExpCallee(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr) && expr.text === 'RegExp') return true;
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'RegExp') return true;
  return false;
}

export function findRegexNodes(sourceText: string, fileName = 'file.ts'): RegexFinding[] {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const findings: RegexFinding[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isRegularExpressionLiteral(node)) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      findings.push({
        line: line + 1,
        kind: 'literal',
        signature: `literal:${node.getText(sourceFile)}`,
      });
    } else if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && isRegExpCallee(node.expression)) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      findings.push({
        line: line + 1,
        kind: 'constructor',
        signature: `constructor:${collapseWhitespace(node.getText(sourceFile))}`,
      });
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

function listDiffEntries(cwd: string, base: string, head?: string): DiffEntry[] {
  const diffArgs = head ? ['diff', '--name-status', '-M', base, head] : ['diff', '--name-status', '-M', base];
  const output = git(cwd, ...diffArgs);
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

function readRefFile(cwd: string, ref: string, path: string): string | null {
  try {
    return execFileSync('git', ['-C', cwd, 'show', `${ref}:${path}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

export function checkDiffForAddedRegex(
  root: string = process.cwd(),
  base: string = resolveBase(root),
  head?: string,
): RegexViolation[] {
  const violations: RegexViolation[] = [];
  for (const entry of listDiffEntries(root, base, head)) {
    if (!CODE_EXTENSIONS.has(extname(entry.newPath))) continue;
    const headText = head ? readRefFile(root, head, entry.newPath) : readFileSync(join(root, entry.newPath), 'utf8');
    if (headText === null) continue;
    const headNodes = findRegexNodes(headText, entry.newPath);
    const baseText = entry.status.startsWith('A') ? null : readRefFile(root, base, entry.oldPath);
    const baseNodes = baseText === null ? [] : findRegexNodes(baseText, entry.oldPath);

    const remaining = new Map<string, number>();
    for (const node of baseNodes) {
      remaining.set(node.signature, (remaining.get(node.signature) ?? 0) + 1);
    }

    for (const finding of headNodes) {
      const count = remaining.get(finding.signature) ?? 0;
      if (count > 0) {
        remaining.set(finding.signature, count - 1);
      } else {
        violations.push({ path: entry.newPath, line: finding.line, message: NO_REGEX_MESSAGE });
      }
    }
  }
  return violations;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const base = resolveBase(root);
  const head = process.env.NO_REGEX_HEAD?.trim() || undefined;
  const violations = checkDiffForAddedRegex(root, base, head);
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`${v.path}:${v.line}: ${v.message}`);
    }
    process.exitCode = 1;
  } else {
    console.log('no-regex check passed');
  }
}
