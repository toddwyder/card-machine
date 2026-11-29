#!/usr/bin/env node
// The model each call used, read from a card session's own trace file.
//
// Mastra writes every model call to the session's observability DuckDB
// (observability.duckdb in the session folder), not to the Run view. This reads
// that file back and prints which model answered each call, and which agent made
// it. Queries are filtered in SQL: a long session's trace runs to gigabytes.
//
// Usage: node .agents/skills/verify-card-machine/scripts/call-models.ts <session dir | trace file> [--each]

import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

type Row = Record<string, unknown>;
type Call = { at: number; agent: string; model: string };

const [target, ...flags] = process.argv.slice(2);
if (!target) {
  console.error('usage: call-models.ts <session dir | trace file> [--each]');
  process.exit(2);
}

let stats;
try {
  stats = statSync(target);
} catch {
  console.error(`no trace file at ${target}`);
  process.exit(1);
}
const file = stats.isDirectory() ? join(target, 'observability.duckdb') : target;

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const { DuckDBInstance } = createRequire(join(repo, 'package.json'))('@duckdb/node-api') as {
  DuckDBInstance: { create(path: string, options: Row): Promise<{ connect(): Promise<Connection> }> };
};

type Connection = {
  runAndReadAll(sql: string): Promise<{ getRowObjectsJS(): Row[] }>;
  closeSync?: () => void;
};

type Instance = { closeSync?: () => void; connect(): Promise<Connection> };

// The session may still be writing, and DuckDB allows one writer: retry while locked.
async function query(sql: string, { attempts = 10, waitMs = 500 }: { attempts?: number; waitMs?: number } = {}): Promise<Row[]> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const instance = (await DuckDBInstance.create(file, { access_mode: 'READ_ONLY' })) as Instance;
      const connection = await instance.connect();
      const result = await connection.runAndReadAll(sql);
      const rows = result.getRowObjectsJS();
      connection.closeSync?.();
      instance.closeSync?.();
      return rows;
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!/lock|No such file/i.test(message)) throw error;
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }
  throw lastError;
}

function attributes(raw: unknown): Row {
  try {
    const values = JSON.parse(typeof raw === 'string' ? raw : '{}') as unknown;
    return values && typeof values === 'object' ? (values as Row) : {};
  } catch {
    return {};
  }
}

function agentName(row: Row): string {
  const values = attributes(row.attributes);
  const chosen = [values.agentId, values.entityId, row.name].find(value => typeof value === 'string' && value) ?? '';
  const named = /agent run: '(.+)'/.exec(String(chosen));
  return named ? String(named[1]) : String(chosen);
}

const calls = await query(
  "select spanId, parentSpanId, timestamp, attributes from span_events where spanType = 'model_inference' and eventType = 'end' order by timestamp",
);
if (calls.length === 0) {
  console.error(`no finished model call in ${file}`);
  process.exit(1);
}

// A call sits under model_step, which sits under the agent that made the call.
const parents = new Map(
  (
    await query("select spanId, parentSpanId, spanType from span_events where eventType = 'start' order by timestamp")
  ).map(row => [String(row.spanId), row]),
);
const agents = new Map(
  (await query("select spanId, name, attributes from span_events where spanType = 'agent_run' and eventType = 'start'"))
    .map(row => [String(row.spanId), agentName(row)]),
);

function agentOf(call: Row): string {
  let parent = parents.get(String(call.parentSpanId));
  for (let hop = 0; parent && hop < 10; hop++) {
    if (parent.spanType === 'agent_run') return agents.get(String(parent.spanId)) ?? '';
    parent = parents.get(String(parent.parentSpanId));
  }
  return '';
}

const rows: Call[] = calls.map(call => {
  const values = attributes(call.attributes);
  return {
    at: Number(call.timestamp),
    agent: agentOf(call),
    model: `${String(values.provider ?? 'unknown')}/${String(values.model ?? 'unknown')}`,
  };
});

const counts = new Map<string, number>();
for (const call of rows) counts.set(call.model, (counts.get(call.model) ?? 0) + 1);
for (const [model, count] of [...counts].sort((a, b) => b[1] - a[1])) {
  console.log(`${String(count).padStart(4)}  ${model}`);
}
console.log(`${String(rows.length).padStart(4)}  calls in ${file}`);
if (flags.includes('--each')) {
  for (const call of rows) {
    const at = new Date(call.at).toISOString();
    console.log(`  ${at}  ${call.model}${call.agent ? `  ${call.agent}` : ''}`);
  }
}
