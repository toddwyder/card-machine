#!/usr/bin/env node
// The verify map is how a person finds the proof for a surface they are about to change. A row that
// names a file which no longer exists sends them to nothing, so every source path and proof guide in
// it is checked here, where CI runs it.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAP_PATH = '.agents/skills/verify-card-machine/features/README.md';

export const NO_SOURCE_MESSAGE = 'names no source path';
export const MISSING_SOURCE_MESSAGE = 'names a source path that does not exist';
export const MISSING_PROOF_MESSAGE = 'names a proof guide that does not exist';

export interface MapRow {
  feature: string;
  sources: string[];
  proof: string | null;
}

export interface MapProblem {
  feature: string;
  problem: string;
  path: string;
}

function cells(line: string): string[] {
  const inner = line.slice(1, line.endsWith('|') ? line.length - 1 : line.length);
  return inner.split('|').map(cell => cell.trim());
}

function backticked(cell: string): string[] {
  const values: string[] = [];
  let rest = cell;
  while (true) {
    const open = rest.indexOf('`');
    if (open < 0) return values;
    const close = rest.indexOf('`', open + 1);
    if (close < 0) return values;
    values.push(rest.slice(open + 1, close));
    rest = rest.slice(close + 1);
  }
}

function proofTarget(cell: string): string | null {
  const open = cell.indexOf('](');
  if (open < 0) return null;
  const close = cell.indexOf(')', open + 2);
  if (close < 0) return null;
  return cell.slice(open + 2, close);
}

/** Reads the map's table rows: the feature, the files it covers, and the guide that proves them. */
export function readMap(text: string): MapRow[] {
  const rows: MapRow[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const parts = cells(trimmed);
    if (parts.length < 3) continue;
    const feature = parts[0];
    if (feature === 'Feature' || feature.startsWith('---')) continue;
    rows.push({ feature, sources: backticked(parts[1]), proof: proofTarget(parts[2]) });
  }
  return rows;
}

/** Every row names files that exist and a guide that exists, relative to the map itself. */
export function mapProblems(root: string, mapPath: string, text: string): MapProblem[] {
  const problems: MapProblem[] = [];
  const directory = dirname(resolve(root, mapPath));
  for (const row of readMap(text)) {
    if (row.sources.length === 0) {
      problems.push({ feature: row.feature, problem: NO_SOURCE_MESSAGE, path: '' });
    }
    for (const source of row.sources) {
      if (!existsSync(resolve(root, source))) {
        problems.push({ feature: row.feature, problem: MISSING_SOURCE_MESSAGE, path: source });
      }
    }
    if (row.proof === null) {
      problems.push({ feature: row.feature, problem: MISSING_PROOF_MESSAGE, path: '' });
    } else if (!existsSync(resolve(directory, row.proof))) {
      problems.push({ feature: row.feature, problem: MISSING_PROOF_MESSAGE, path: row.proof });
    }
  }
  return problems;
}

function main(): void {
  const text = readFileSync(resolve(ROOT, MAP_PATH), 'utf8');
  const rows = readMap(text);
  if (rows.length === 0) {
    console.error(`${MAP_PATH}: no feature rows.`);
    process.exit(1);
  }
  const problems = mapProblems(ROOT, MAP_PATH, text);
  if (problems.length > 0) {
    for (const problem of problems) {
      console.error(`${problem.feature}: ${problem.problem}${problem.path === '' ? '' : `: ${problem.path}`}`);
    }
    process.exit(1);
  }
  console.log(`Every one of the ${String(rows.length)} features in the verify map names files that exist and a guide that exists.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
