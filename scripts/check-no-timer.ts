#!/usr/bin/env node
// CI check: rejects a pull request that adds or replaces a timer (setInterval/setTimeout, systemd timer, or workflow schedule).
// Reads code and config structure without holding any regex itself.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export type ApprovedSchedule = {
  what: string;
  where: string;
  cadence: string;
  reason: string;
  /** Checkout path whose schedules this approval covers; absent when it is armed outside every checkout. */
  path?: string;
};

// Todd's decisions, 4 Dec (PLAN.md): Root's hourly audit and the existing weekly
// skills update are the only approved schedules. Both are armed outside a
// checkout, so no file a pull request adds or changes can claim either one.
export const APPROVED_SCHEDULES: ApprovedSchedule[] = [
  {
    what: "Root's hourly audit",
    where: 'Root arms it at run start, in its own Mastra store',
    cadence: '0 * * * *',
    reason: 'Todd, 4 Dec: Root rereads the work each hour and posts ketchup when something changed.',
  },
  {
    what: 'Weekly skills update',
    where: 'the host that updates the shared skills',
    cadence: 'weekly',
    reason: 'Todd, 4 Dec: the existing skills update is the only schedule on a host.',
  },
];

export const NO_TIMER_MESSAGE = `Use an event. The only approved schedules are ${APPROVED_SCHEDULES.map((entry) => entry.what).join(
  ' and ',
)}; a timer needs Todd's OK.`;

export function describeApprovedSchedules(): string {
  return APPROVED_SCHEDULES.map((entry) => `${entry.what} (${entry.cadence}, ${entry.where})`).join('; ');
}

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const TIMER_FUNCTIONS = new Set(['setInterval', 'setTimeout']);

export type TimerFinding = {
  line: number;
  endLine: number;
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
        const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
        findings.push({
          line: start.line + 1,
          endLine: end.line + 1,
          kind: callee,
        });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return findings;
}

export function findSystemdTimers(filePath: string, content: string): TimerFinding[] {
  const findings: TimerFinding[] = [];
  const lines = content.replaceAll('\r', '').split('\n');
  if (filePath.endsWith('.timer')) {
    findings.push({ line: 1, endLine: Math.max(1, lines.length), kind: 'systemd-timer-file' });
    return findings;
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === '[Timer]') {
      let endLine = i + 1;
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextTrimmed = lines[j].trim();
        if (nextTrimmed.startsWith('[') && nextTrimmed.endsWith(']')) break;
        if (nextTrimmed) endLine = j + 1;
      }
      findings.push({ line: i + 1, endLine, kind: 'systemd-timer-section' });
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
        findings.push({ line: i + 1, endLine: i + 1, kind: 'workflow-schedule' });
      }
      continue;
    }
    if (inOnBlock && indent > onIndent) {
      if (trimmed === 'schedule:' || trimmed.startsWith('schedule:')) {
        let endLine = i + 1;
        const scheduleIndent = indent;
        for (let j = i + 1; j < lines.length; j += 1) {
          const childRaw = lines[j];
          const childTrimmed = childRaw.trim();
          if (!childTrimmed || childTrimmed.startsWith('#')) continue;
          const childIndent = childRaw.length - childRaw.trimStart().length;
          if (childIndent <= scheduleIndent) break;
          endLine = j + 1;
        }
        findings.push({ line: i + 1, endLine, kind: 'workflow-schedule' });
      }
    }
  }
  return findings;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** The cadence a schedule finding names, or null when it names none. */
export function scheduleCadence(content: string, finding: TimerFinding): string | null {
  if (finding.kind === 'setInterval' || finding.kind === 'setTimeout') return null;
  const lines = content.replaceAll('\r', '').split('\n');
  for (let line = finding.line; line <= finding.endLine && line <= lines.length; line += 1) {
    const trimmed = lines[line - 1].trim();
    if (trimmed.startsWith('cron:')) return unquote(trimmed.slice('cron:'.length));
    if (trimmed.startsWith('OnCalendar=')) return unquote(trimmed.slice('OnCalendar='.length));
  }
  return null;
}

/** The approval that covers this finding, or null. An approval covers one path and one cadence. */
export function approvedScheduleFor(path: string, cadence: string | null): ApprovedSchedule | null {
  if (cadence === null) return null;
  return APPROVED_SCHEDULES.find((entry) => entry.path === path && entry.cadence === cadence) ?? null;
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

// Parse `git diff -U0` for one file and return the set of 1-based line numbers in the new file
// whose trimmed text the change adds. A line whose text also leaves the same file, anywhere in it,
// was moved rather than added, so it does not count: git splits a move that spans more than a few
// unchanged lines into separate hunks, and a timer that only changes place is still the timer the
// file already had.
function changedNewLines(cwd: string, base: string, filePath: string, head?: string): Set<number> {
  const args = head
    ? ['diff', '-U0', base, head, '--', filePath]
    : ['diff', '-U0', base, '--', filePath];
  const diff = git(cwd, ...args);
  const changed = new Set<number>();
  const removedCounts = new Map<string, number>();
  const addedEntries: Array<{ lineNumber: number; trimmed: string }> = [];
  const lines = diff.replaceAll('\r', '').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.startsWith('@@ ')) {
      i += 1;
      continue;
    }
    const plusIdx = line.indexOf(' +');
    const endMarker = line.indexOf(' @@', plusIdx + 2);
    if (plusIdx === -1 || endMarker === -1) {
      i += 1;
      continue;
    }
    const rangeSpec = line.slice(plusIdx + 2, endMarker);
    const commaIdx = rangeSpec.indexOf(',');
    const startLine = Number.parseInt(commaIdx === -1 ? rangeSpec : rangeSpec.slice(0, commaIdx), 10);
    let currentNewLine = startLine;
    i += 1;
    while (i < lines.length && !lines[i].startsWith('@@ ') && !lines[i].startsWith('diff --git ')) {
      const hunkLine = lines[i];
      if (hunkLine.startsWith('-') && !hunkLine.startsWith('---')) {
        const trimmed = hunkLine.slice(1).trim();
        removedCounts.set(trimmed, (removedCounts.get(trimmed) ?? 0) + 1);
      } else if (hunkLine.startsWith('+') && !hunkLine.startsWith('+++')) {
        addedEntries.push({ lineNumber: currentNewLine, trimmed: hunkLine.slice(1).trim() });
        currentNewLine += 1;
      }
      i += 1;
    }
  }
  for (const entry of addedEntries) {
    const remaining = removedCounts.get(entry.trimmed) ?? 0;
    if (remaining > 0) {
      removedCounts.set(entry.trimmed, remaining - 1);
    } else {
      changed.add(entry.lineNumber);
    }
  }
  return changed;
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

function findingTouchesChangedLines(finding: TimerFinding, changedLines: Set<number>): boolean {
  if (TIMER_FUNCTIONS.has(finding.kind)) {
    // For JS timers, flag when the timer call line itself or its closing/delay line changed.
    return changedLines.has(finding.line) || changedLines.has(finding.endLine);
  }
  // For systemd timers and workflow schedules, flag when any line of the timer/schedule block changed.
  for (let line = finding.line; line <= finding.endLine; line += 1) {
    if (changedLines.has(line)) return true;
  }
  return false;
}

export function checkDiffForAddedTimers(
  root: string = process.cwd(),
  base: string = resolveBase(root),
  head?: string,
): TimerViolation[] {
  const violations: TimerViolation[] = [];
  for (const entry of listDiffEntries(root, base, head)) {
    const headText = head ? readRefFile(root, head, entry.newPath) : readFileSync(join(root, entry.newPath), 'utf8');
    if (headText === null) continue;
    const headFindings = findingsForFile(entry.newPath, headText);
    if (headFindings.length === 0) continue;

    if (entry.status.startsWith('A')) {
      for (const finding of headFindings) {
        if (approvedScheduleFor(entry.newPath, scheduleCadence(headText, finding))) continue;
        violations.push({ path: entry.newPath, line: finding.line, message: NO_TIMER_MESSAGE });
      }
      continue;
    }

    const changed = changedNewLines(root, base, entry.newPath, head);
    for (const finding of headFindings) {
      if (!findingTouchesChangedLines(finding, changed)) continue;
      if (approvedScheduleFor(entry.newPath, scheduleCadence(headText, finding))) continue;
      violations.push({ path: entry.newPath, line: finding.line, message: NO_TIMER_MESSAGE });
    }
  }
  return violations;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const base = resolveBase(root);
  const head = process.env.NO_TIMER_HEAD?.trim() || undefined;
  const violations = checkDiffForAddedTimers(root, base, head);
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`${v.path}:${v.line}: ${v.message}`);
    }
    console.error(`Approved schedules: ${describeApprovedSchedules()}.`);
    process.exitCode = 1;
  } else {
    console.log(`no-timer check passed; approved schedules: ${describeApprovedSchedules()}.`);
  }
}
