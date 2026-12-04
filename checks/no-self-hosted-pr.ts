#!/usr/bin/env node
// CI check: a workflow that runs on pull requests may not name a self-hosted runner.
// Reads the YAML line structure without holding any regex itself.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKFLOWS = join('.github', 'workflows');

type Finding = { file: string; line: number; message: string };

type YamlLine = { number: number; raw: string; indent: number; key: string | null; value: string };

function isWorkflow(name: string): boolean {
  return name.endsWith('.yml') || name.endsWith('.yaml');
}

function workflowFiles(root: string): string[] {
  const directory = join(root, WORKFLOWS);
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isWorkflow(entry.name))
    .map((entry) => join(WORKFLOWS, entry.name))
    .sort();
}

function splitLines(source: string): string[] {
  return source.replaceAll('\r', '').split('\n');
}

function indentOf(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === ' ') count += 1;
  return count;
}

function unquote(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** The line without its trailing comment. A `#` only starts a comment outside quotes and after a space. */
function withoutComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) return line.slice(0, i);
  }
  return line;
}

function colonOutsideQuotes(text: string): number {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ':') return i;
  }
  return -1;
}

/** One meaningful YAML line, or null for a blank or comment-only line. List markers are stripped before the key. */
function parseLine(raw: string, number: number): YamlLine | null {
  const text = withoutComment(raw);
  if (!text.trim()) return null;
  let body = text.trim();
  if (body.startsWith('- ') || body === '-') body = body.slice(1).trim();
  const colon = colonOutsideQuotes(body);
  if (colon === -1) return { number, raw: text, indent: indentOf(text), key: null, value: body };
  return {
    number,
    raw: text,
    indent: indentOf(text),
    key: unquote(body.slice(0, colon)),
    value: body.slice(colon + 1).trim(),
  };
}

function parseWorkflow(source: string): YamlLine[] {
  const lines: YamlLine[] = [];
  const raws = splitLines(source);
  for (let i = 0; i < raws.length; i += 1) {
    const parsed = parseLine(raws[i], i + 1);
    if (parsed === null) continue;
    if (parsed.raw.trimStart().startsWith('#')) continue;
    lines.push(parsed);
  }
  return lines;
}

function triggerText(lines: YamlLine[]): string {
  const start = lines.findIndex((line) => line.key === 'on' && line.indent === 0);
  if (start === -1) return '';
  if (lines[start].value) return lines[start].value;
  const block: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.indent === 0) break;
    block.push(line.raw.trim());
  }
  return block.join('\n');
}

/** The runner declaration on this line and on every line indented under it. */
function runnerText(lines: YamlLine[], index: number): string {
  const values = [lines[index].value];
  for (const next of lines.slice(index + 1)) {
    if (next.indent <= lines[index].indent) break;
    values.push(next.raw);
  }
  return values.join('\n');
}

function namesSelfHostedRunner(lines: YamlLine[], index: number): boolean {
  const text = runnerText(lines, index);
  if (text.includes('self-hosted')) return true;
  if (!text.includes('${{')) return false;
  return lines.some((line) => line.key !== null && line.key !== 'name' && line.key !== 'run' && line.value.includes('self-hosted'));
}

function repoPath(root: string, file: string): string {
  return relative(root, join(root, file)).replaceAll('\\', '/');
}

export function checkNoSelfHostedPr(root: string = process.cwd()): string[] {
  const findings: Finding[] = [];
  for (const file of workflowFiles(root)) {
    const source = readFileSync(join(root, file), 'utf8');
    const lines = parseWorkflow(source);
    if (!triggerText(lines).includes('pull_request')) continue;
    for (const [index, line] of lines.entries()) {
      if (line.key !== 'runs-on') continue;
      if (!namesSelfHostedRunner(lines, index)) continue;
      findings.push({
        file: repoPath(root, file),
        line: line.number,
        message:
          'a pull_request or pull_request_target workflow names a self-hosted runner; run untrusted pull requests on a GitHub-hosted runner',
      });
    }
  }
  return findings.map((finding) => `${finding.file}:${finding.line}: ${finding.message}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = checkNoSelfHostedPr(resolve(process.argv[2] ?? '.'));
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('No pull-request workflow runs on a self-hosted runner.');
  }
}
