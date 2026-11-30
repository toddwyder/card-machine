import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { SpanType } from '@mastra/core/observability';

import { DuckDBStore } from '@mastra/duckdb';

import { pruneRunTraces, TRACE_MAX_BYTES } from './card-run.ts';
import { scratchDir } from '../scripts/scratch-dir.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

async function withStore<T>(path: string, run: (store: DuckDBStore) => Promise<T>): Promise<T> {
  const store = new DuckDBStore({ path });
  try {
    await store.init();
    return await run(store);
  } finally {
    await store.close();
  }
}

async function plantSpan(path: string, name: string, startedAt: Date): Promise<void> {
  await withStore(path, async store => {
    await store.observability.createSpan({
      span: {
        traceId: `trace-${name}`,
        spanId: `span-${name}`,
        name,
        spanType: SpanType.GENERIC,
        isEvent: false,
        startedAt,
        endedAt: startedAt,
      },
    });
  });
}

async function spanNames(path: string): Promise<string[]> {
  return withStore(path, async store => {
    const rows = (await store.db.query('select distinct name from span_events order by name')) as Array<{ name: string }>;
    return rows.map(row => String(row.name));
  });
}

test('the end of a card drops trace rows older than a day, so the store cannot grow without limit', async t => {
  const dir = mkdtempSync(join(scratchDir, 'card-run-traces-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'observability.duckdb');

  await plantSpan(path, 'old-run', new Date(Date.now() - 3 * DAY_MS));
  await plantSpan(path, 'recent-run', new Date(Date.now() - 60_000));
  assert.deepEqual(await spanNames(path), ['old-run', 'recent-run']);

  const result = await pruneRunTraces(dir);

  assert.equal(result.found, true);
  assert.equal(result.dropped, false);
  // The stale row is gone and the recent one stayed: cleanup prunes rather than throwing the run away.
  assert.deepEqual(await spanNames(path), ['recent-run']);
});

test('a trace store over the cap is dropped instead of left to fill the disk', async t => {
  const dir = mkdtempSync(join(scratchDir, 'card-run-traces-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'observability.duckdb');
  await plantSpan(path, 'recent-run', new Date(Date.now() - 60_000));
  assert.ok(statSync(path).size > 0);

  // A cap of one byte stands in for a store DuckDB will not shrink: the run's traces go.
  const result = await pruneRunTraces(dir, { maxBytes: 1 });

  assert.equal(result.dropped, true);
  assert.equal(result.bytesAfter, 0);
  assert.throws(() => statSync(path), /ENOENT/);
  assert.ok(TRACE_MAX_BYTES >= 500_000_000);
});

test('a run without a trace store is not a failure', async t => {
  const dir = mkdtempSync(join(scratchDir, 'card-run-traces-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'run.json'), '{}\n');

  assert.deepEqual(await pruneRunTraces(dir), { found: false, bytesBefore: 0, bytesAfter: 0, dropped: false });
});
