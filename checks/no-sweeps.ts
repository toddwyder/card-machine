#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const WORKFLOWS = join('.github', 'workflows');

const KILL = /\b(?:pkill|killall)\b|\bkill\s+(?:-\S+|\$|["']?\d)/;
const STOP_UNIT = /\bsystemctl\b[^\n]*\b(?:stop|kill)\b/;
const DELETE = /(?:^|[\s;&|'"`])rm\s+|\bgit\s+clean\b|\bfind\b[^\n]*\s-delete\b|\btruncate\s+-s\s+0/;

function ownDirectory(argument: string): boolean {
  return /^`\/home\/ubuntu\/\.local\/state\/julia-scratch\/card-\$\{runId\}(?:-[\w-]+)?(?:\/[\w.-]+)*`$/.test(argument)
    && !argument.slice(1, -1).split('/').includes('..');
}

function ownUnits(command: string): boolean {
  const literals = /(['"`])([^'"`]*?)\1/g;
  const tokens = [...command.matchAll(literals)].map(match => match[2]);
  if (!/^[\s,\[\]]*$/.test(command.replace(literals, ''))) return false;
  const operation = tokens.findIndex(token => token === 'stop' || token === 'kill');
  return tokens[0] === 'systemctl' && operation > 0 && tokens.length > operation + 1
    && tokens.slice(operation + 1).every(token => /^card-\$\{runId\}-[\w-]+$/.test(token));
}

function endOfCall(source: string, start: number): number {
  let depth = 1;
  let quote = '';
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\\') {
      index += 1;
    } else if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')' && --depth === 0) {
      return index;
    }
  }
  return source.length;
}

function withoutComment(line: string): string {
  return line.replace(/\s+(?:\/\/|#).*$/, '');
}

function walk(root: string, directory: string, out: string[]): void {
  const full = join(root, directory);
  if (!existsSync(full)) return;
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    if (entry.name === 'fixtures' || entry.name === 'guards') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      walk(root, path, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) continue;
    out.push(path.replaceAll('\\', '/'));
  }
}

function machineFiles(root: string): string[] {
  const files: string[] = [];
  walk(root, 'machine', files);
  return files.filter(file => CODE_EXTENSIONS.has(extname(file))).sort();
}

function workflowFiles(root: string): string[] {
  const directory = join(root, WORKFLOWS);
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .map(entry => join(WORKFLOWS, entry.name).replaceAll('\\', '/'))
    .sort();
}

function scan(root: string, file: string, findings: string[]): void {
  const lines = readFileSync(join(root, file), 'utf8').split(/\r?\n/);
  const source = lines.map(raw => /^\s*(?:\/\/|#|\*|\/\*)/.test(raw) ? '' : withoutComment(raw)).join('\n');
  const deletionNames = ['rmSync', 'rmdirSync', 'unlinkSync', 'rimraf', 'rm', 'rmdir', 'unlink'];
  for (const match of source.matchAll(/\b(rmSync|rmdirSync|unlinkSync|rm|rmdir|unlink)\s+as\s+(\w+)/g)) {
    deletionNames.push(match[2]);
  }
  const names = deletionNames.join('|');
  const calls = new RegExp(`\\b(process\\s*\\.\\s*kill|[\\w]+\\s*\\.\\s*kill|${names}|execFileSync|execFile|execSync|exec|spawnSync|spawn)\\s*\\(`, 'g');
  for (const match of source.matchAll(calls)) {
    const start = match.index + match[0].length;
    const body = source.slice(start, endOfCall(source, start));
    const at = `${file}:${source.slice(0, match.index).split('\n').length}`;
    const name = match[1].replaceAll(/\s/g, '');
    if (name.endsWith('.kill')) {
      if (name !== 'process.kill' || !/^[^,]+,\s*0\s*$/.test(body)) {
        findings.push(`${at}: code kills a process; the cleanup session owns every signal`);
      }
    } else if (deletionNames.includes(name)) {
      const target = /^\s*(`[^`]*`|'[^']*'|"[^"]*")\s*(?:,|$)/.exec(body)?.[1] ?? '';
      if (!ownDirectory(target)) {
        findings.push(`${at}: code deletes outside this run's own directory; deleting belongs to the cleanup session`);
      }
    } else {
      if ((STOP_UNIT.test(body) || /['"](?:stop|kill)['"]/.test(body) && /['"]systemctl['"]/.test(body)) && !ownUnits(body)) {
        findings.push(`${at}: code stops a unit outside this run's card-<run-id>-* units`);
      }
      if (KILL.test(body) || /^\s*['"](?:kill|pkill|killall)['"]\s*,/.test(body)) {
        findings.push(`${at}: code kills a process; the cleanup session owns every signal`);
      }
      if (DELETE.test(body) || /^\s*['"](?:rm|rmdir|unlink)['"]\s*,/.test(body)) {
        findings.push(`${at}: code deletes outside this run's own directory; deleting belongs to the cleanup session`);
      }
    }
  }
  if (!/\.ya?ml$/.test(file)) return;
  for (const [index, raw] of lines.entries()) {
    if (/^\s*#/.test(raw)) continue;
    const line = withoutComment(raw);
    const at = `${file}:${index + 1}`;
    if (KILL.test(line)) findings.push(`${at}: code kills a process; the cleanup session owns every signal`);
    if (STOP_UNIT.test(line)) findings.push(`${at}: code stops a unit outside this run's card-<run-id>-* units`);
    if (DELETE.test(line)) findings.push(`${at}: code deletes outside this run's own directory; deleting belongs to the cleanup session`);
  }
}

export function checkNoSweeps(root: string = process.cwd()): string[] {
  const findings: string[] = [];
  for (const file of [...machineFiles(root), ...workflowFiles(root)]) scan(root, file, findings);
  return findings;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = checkNoSweeps(resolve(process.argv[2] ?? '.'));
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('Machine code and workflows kill, stop and delete nothing outside a run of their own.');
  }
}
