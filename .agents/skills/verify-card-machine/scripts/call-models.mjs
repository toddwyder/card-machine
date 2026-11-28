#!/usr/bin/env node
// The model each call used, read from a card session's own trace file.
//
// Mastra writes every model call to the session's observability DuckDB
// (observability.duckdb in the session folder), not to the Run view. This reads
// that file back and prints which model answered each call, and which agent made
// it. Queries are filtered in SQL: a long session's trace runs to gigabytes.
//
// Usage: node .agents/skills/verify-card-machine/scripts/call-models.mjs <session dir | trace file> [--each]

import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [target, ...flags] = process.argv.slice(2);
if (!target) {
  console.error('usage: call-models.mjs <session dir | trace file> [--each]');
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

const { createRequire } = await import('node:module');
const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const { DuckDBInstance } = createRequire(join(repo, 'package.json'))('@duckdb/node-api');

// The session may still be writing, and DuckDB allows one writer: retry while locked.
async function query(sql, { attempts = 10, waitMs = 500 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const instance = await DuckDBInstance.create(file, { access_mode: 'READ_ONLY' });
      const connection = await instance.connect();
      const result = await connection.runAndReadAll(sql);
      const rows = result.getRowObjectsJS();
      connection.closeSync?.();
      instance.closeSync?.();
      return rows;
    } catch (error) {
      lastError = error;
      if (!/lock|No such file/i.test(String(error?.message))) throw error;
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }
  throw lastError;
}

function attributes(raw) {
  try {
    const values = JSON.parse(raw ?? '{}');
    return values && typeof values === 'object' ? values : {};
  } catch {
    return {};
  }
}

function agentName(row) {
  const values = attributes(row.attributes);
  const chosen = [values.agentId, values.entityId, row.name].find(value => typeof value === 'string' && value) ?? '';
  const named = /agent run: '(.+)'/.exec(chosen);
  return named ? named[1] : chosen;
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

function agentOf(call) {
  let parent = parents.get(String(call.parentSpanId));
  for (let hop = 0; parent && hop < 10; hop++) {
    if (parent.spanType === 'agent_run') return agents.get(String(parent.spanId)) ?? '';
    parent = parents.get(String(parent.parentSpanId));
  }
  return '';
}

const rows = calls.map(call => {
  const values = attributes(call.attributes);
  return {
    at: Number(call.timestamp) || call.timestamp,
    agent: agentOf(call),
    model: `${values.provider ?? 'unknown'}/${values.model ?? 'unknown'}`,
  };
});

const counts = new Map();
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
