#!/usr/bin/env node
// CI check: rejects a pull request that adds a timer (setInterval/setTimeout, systemd timer, or workflow schedule).
// Reads code and config structure without holding any regex itself.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const NO_TIMER_MESSAGE = "Use an event. A timer needs Todd's OK.";

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const TIMER_FUNCTIONS = new Set(['setInterval', 'setTimeout']);

export type TimerFinding = {
  line: number;
  kind: string;
};

export type TimerViolation = {
  path: string;
  line: number;
  message: string;
};

export function findTimerNodes(sourceText: string, fileName = 'file.ts'): TimerFinding[] {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const findings: TimerFinding[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      let callee = '';
      if (ts.isIdentifier(expr)) {
        callee = expr.text;
      } else if (ts.isPropertyAccessExpression(expr)) {
        callee = expr.name.text;
      }
      if (TIMER_FUNCTIONS.has(callee)) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        findings.push({ line: line + 1, kind: callee });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return findings;
}

export function findSystemdTimers(filePath: string, content: string): TimerFinding[] {
  const findings: TimerFinding[] = [];
  if (filePath.endsWith('.timer')) {
    findings.push({ line: 1, kind: 'systemd-timer-file' });
    return findings;
  }
  const lines = content.replaceAll('\r', '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === '[Timer]') {
      findings.push({ line: i + 1, kind: 'systemd-timer-section' });
    }
  }
  return findings;
}

export function findWorkflowSchedules(filePath: string, content: string): TimerFinding[] {
  const normalized = filePath.replaceAll('\\', '/');
  if (!normalized.startsWith('.github/workflows/') || (!normalized.endsWith('.yml') && !normalized.endsWith('.yaml'))) {
    return [];
  }
  const findings: TimerFinding[] = [];
  const lines = content.replaceAll('\r', '').split('\n');
  let inOnBlock = false;
  let onIndent = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent === 0) {
      inOnBlock = trimmed === 'on:' || trimmed.startsWith('on: ');
      onIndent = indent;
      if (trimmed.startsWith('on:') && trimmed.includes('schedule')) {
        findings.push({ line: i + 1, kind: 'workflow-schedule' });
      }
      continue;
    }
    if (inOnBlock && indent > onIndent) {
      if (trimmed === 'schedule:' || trimmed.startsWith('schedule:')) {
        findings.push({ line: i + 1, kind: 'workflow-schedule' });
      }
    }
  }
  return findings;
}

type DiffEntry = { status: string; oldPath: string; newPath: string };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

function resolveBase(cwd: string): string {
  const configured = process.env.NO_TIMER_BASE || process.env.LANGUAGE_RULE_BASE;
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

function findingsForFile(filePath: string, content: string): TimerFinding[] {
  const findings: TimerFinding[] = [];
  if (CODE_EXTENSIONS.has(extname(filePath))) {
    findings.push(...findTimerNodes(content, filePath));
  }
  findings.push(...findSystemdTimers(filePath, content));
  findings.push(...findWorkflowSchedules(filePath, content));
  return findings;
}

export function checkDiffForAddedTimers(root: string = process.cwd(), base: string = resolveBase(root)): TimerViolation[] {
  const violations: TimerViolation[] = [];
  for (const entry of listDiffEntries(root, base)) {
    const headText = readFileSync(join(root, entry.newPath), 'utf8');
    const headFindings = findingsForFile(entry.newPath, headText);
    const baseText = entry.status.startsWith('A') ? null : readBaseFile(root, base, entry.oldPath);
    const baseCount = baseText === null ? 0 : findingsForFile(entry.oldPath, baseText).length;
    if (headFindings.length > baseCount) {
      for (const finding of headFindings.slice(baseCount)) {
        violations.push({ path: entry.newPath, line: finding.line, message: NO_TIMER_MESSAGE });
      }
    }
  }
  return violations;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const base = resolveBase(root);
  const violations = checkDiffForAddedTimers(root, base);
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`${v.path}:${v.line}: ${v.message}`);
    }
    process.exitCode = 1;
  } else {
    console.log('no-timer check passed');
  }
}
