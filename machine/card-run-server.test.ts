import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { Mastra } from '@mastra/core/mastra';

import {
  answerCardRun,
  cardsFrom,
  createCardRunHost,
  START_ROUTE,
  startCardRunServer,
  type CardRunServerOptions,
} from './card-run-server.ts';
import type { ApprovalRequest } from './approval.ts';
import { runIdFor, type CardRunDeps } from './card-run.ts';
import { admitModelsText } from './models.ts';

const temporary: string[] = [];
function scratch(): string {
  const path = mkdtempSync(join(tmpdir(), 'card-run-server-'));
  temporary.push(path);
  return path;
}
after(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

const MODELS = [
  '# defaults: 3',
  'judgment and prose: commandcode/deepseek/deepseek-v4.1-flash',
  'feature, refactoring: commandcode/deepseek/deepseek-v4.1-flash',
  'bug-fix: commandcode/deepseek/deepseek-v4.1-flash',
  'swarm workers: anthropic/claude-sonnet-5-5',
  '',
].join('\n');

const MERGE = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

interface Host {
  root: string;
  options: CardRunServerOptions;
  mastra: Mastra;
  approvals: ApprovalRequest[];
  moves: { identifier: string; stateName?: string; stateId?: string }[];
  comments: { identifier: string; body: string }[];
}

// The same injected everything the workflow tests use: the run never leaves this directory, never
// starts a unit, and never finds the deploy, so it stays live while a second Start arrives.
function host(options: { revision?: string } = {}): Host {
  const root = scratch();
  const started: string[] = [];
  const approvals: ApprovalRequest[] = [];
  const moves: Host['moves'] = [];
  const comments: Host['comments'] = [];
  const deps: Partial<CardRunDeps> = {
    now: () => new Date('2026-12-07T20:51:09Z'),
    readModels: () => admitModelsText(MODELS),
    readFile: path => readFileSync(path, 'utf8'),
    writeFile: (path, contents) => writeFileSync(path, contents, 'utf8'),
    exists: path => existsSync(path),
    readdir: path => readdirSync(path),
    statFile: path => statSync(path),
    mkdirp: (path, mode) => mkdirSync(path, { recursive: true, mode }),
    hashFile: path => createHash('sha256').update(readFileSync(path)).digest('hex'),
    copyFile: (from, to) => copyFileSync(from, to),
    repoFor: () => 'card-machine',
    findPullRequests: async () => [],
    settings: (runDirectory, unit) => {
      const path = join(runDirectory, 'agents', unit, 'settings.json');
      mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
      writeFileSync(path, '{"generated":true}\n');
      return { path, hash: 'settings-hash' };
    },
    startUnit: input => started.push(input.unit),
    stopUnit: () => undefined,
    listUnits: runId => (started.some(unit => unit === `card-${runId}-root`) ? [`card-${runId}-root`] : []),
    probeUnit: ({ runDirectory }) => {
      const store = join(runDirectory, 'store');
      mkdirSync(store, { recursive: true, mode: 0o750 });
      writeFileSync(join(store, 'decisions.tsv'), `JUL-438\t#140\tmerged\t${MERGE}\n`);
      return { unit: 'root', active: false, stateDbMtimeMs: null, decisionsMtimeMs: null, headSha: null };
    },
    // The deploy never serves the merge commit, so the run waits on it instead of finishing.
    fetchRevision: async () => options.revision ?? OTHER,
    rootCommand: () => ['node', 'machine/root-host.ts'],
    readCard: async () => ({ stateId: 'state-ready', stateName: 'Ready' }),
    moveCard: async (identifier, target) => {
      moves.push({ identifier, ...target });
      return { stateId: target.stateId ?? 'state-moved', stateName: target.stateName ?? 'Ready' };
    },
    commentCard: async (identifier, body) => {
      comments.push({ identifier, body });
    },
    sendApproval: async ({ request }) => {
      approvals.push(request);
      return { channel: 'run-log', destinations: ['approval-request.md'] };
    },
    revertMerge: async () => ({ pullRequest: 'https://github.com/toddwyder/card-machine/pull/151' }),
    liveAddressFor: () => 'https://ovh.tail91f394.ts.net/control',
  };
  // The workflow reads the models file for its admission digest, so the test writes its own.
  const modelsFile = join(root, 'pstack-models.md');
  writeFileSync(modelsFile, MODELS);
  const serverOptions: CardRunServerOptions = {
    runsRoot: join(root, 'runs'),
    evidenceRoot: join(root, 'evidence'),
    pstackFile: modelsFile,
    statePath: join(root, 'state', 'card-runs.db'),
    rootPollMs: 1,
    deployPollMs: 5,
    deps,
    now: () => new Date('2026-12-07T20:51:09Z'),
  };
  const { mastra } = createCardRunHost(serverOptions);
  return { root, options: serverOptions, mastra, approvals, moves, comments };
}

/** The token is only in the request the run sent, never written down; read it the way he would. */
function tokenFrom(url: string): string {
  const after = url.split('token=')[1] ?? '';
  return after.split('&')[0] ?? '';
}

async function until(what: string, predicate: () => Promise<boolean> | boolean): Promise<void> {
  for (let attempt = 0; attempt < 4000; attempt += 1) {
    if (await predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`waited for ${what} and it never came`);
}

function ask(socketPath: string, method: string, path: string, body?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { socketPath, method, path, headers: { 'content-type': 'application/json' } },
      reply => {
        const chunks: Buffer[] = [];
        reply.on('data', chunk => chunks.push(Buffer.from(chunk as Buffer)));
        reply.on('end', () => resolve({ status: reply.statusCode ?? 500, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      },
    );
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

describe('what Start sends', () => {
  it('accepts one card, a list of cards, or the queue', () => {
    assert.deepEqual(cardsFrom({ cardId: 'JUL-438' }), ['JUL-438']);
    assert.deepEqual(cardsFrom({ cardId: ' JUL-438 ' }), ['JUL-438']);
    assert.deepEqual(cardsFrom({ cardIds: ['JUL-438', 'JUL-439'] }), ['JUL-438', 'JUL-439']);
    assert.deepEqual(cardsFrom({ cards: ['JUL-438'] }), ['JUL-438']);
  });

  it('refuses a Start with no card, an empty card, or a card that is not one', () => {
    assert.equal(typeof cardsFrom({}), 'string');
    assert.equal(typeof cardsFrom({ cardId: '' }), 'string');
    assert.equal(typeof cardsFrom({ cards: [] }), 'string');
    assert.equal(typeof cardsFrom({ cardId: 'jul-438' }), 'string');
    assert.equal(typeof cardsFrom({ cards: ['JUL-438', ''] }), 'string');
  });

  it('says a bare pull request is not this road yet', () => {
    const said = cardsFrom({ pullRequestUrl: 'https://github.com/toddwyder/card-machine/pull/140' });
    assert.ok(String(said).includes('later PR'), String(said));
  });
});

describe('the card run API', () => {
  it('answers 404 to anything but a start or a run', async () => {
    const h = host();
    try {
      assert.equal((await answerCardRun(h.options, h.mastra, 'GET', '/nope', '')).status, 404);
      assert.equal((await answerCardRun(h.options, h.mastra, 'POST', '/nope', '{}')).status, 404);
      assert.equal((await answerCardRun(h.options, h.mastra, 'GET', '/workflow-runs/no-such-run', '')).status, 404);
      assert.equal((await answerCardRun(h.options, h.mastra, 'POST', START_ROUTE, 'not json')).status, 400);
      assert.equal((await answerCardRun(h.options, h.mastra, 'POST', START_ROUTE, '{"cardId":"jul-438"}')).status, 400);
    } finally {
      await h.mastra.shutdown();
    }
  });

  it('starts a run once and hands the same run back on a second Start', async () => {
    const h = host();
    const runId = runIdFor(['JUL-438'], new Date('2026-12-07T20:51:09Z'));
    try {
      const first = await answerCardRun(h.options, h.mastra, 'POST', START_ROUTE, '{"cardId":"JUL-438"}');
      assert.equal(first.status, 202, JSON.stringify(first.body));
      assert.deepEqual(first.body, { runId, reused: false });

      // The admission is written by the run's own first step, after Start has answered.
      const admission = join(h.options.runsRoot ?? '', runId, 'admission.json');
      await until('the admission', () => existsSync(admission));

      const second = await answerCardRun(h.options, h.mastra, 'POST', START_ROUTE, '{"cardId":"JUL-438"}');
      assert.equal(second.status, 200, JSON.stringify(second.body));
      assert.deepEqual(second.body, { runId, reused: true });

      const status = await answerCardRun(h.options, h.mastra, 'GET', `/workflow-runs/${runId}`, '');
      assert.equal(status.status, 200);
      assert.equal(status.body.runId, runId);
      assert.equal(status.body.status, 'running');
    } finally {
      await h.mastra.shutdown();
    }
  });

  it('takes the answer over the same socket and ends the run', async () => {
    const h = host({ revision: MERGE });
    const runId = runIdFor(['JUL-438'], new Date('2026-12-07T20:51:09Z'));
    try {
      const first = await answerCardRun(h.options, h.mastra, 'POST', START_ROUTE, '{"cardId":"JUL-438"}');
      assert.equal(first.status, 202, JSON.stringify(first.body));
      await until('the approval request', () => h.approvals.length === 1);

      const ask = `/workflow-runs/${runId}/resume`;
      const wrong = await answerCardRun(h.options, h.mastra, 'POST', ask, JSON.stringify({ token: 'no', decision: 'approve' }));
      assert.equal(wrong.status, 409, JSON.stringify(wrong.body));
      assert.ok(String(wrong.body.error).includes('does not match'), String(wrong.body.error));

      const token = tokenFrom(h.approvals[0].approveUrl);
      assert.equal(token.length, 48);
      const answered = await answerCardRun(
        h.options,
        h.mastra,
        'POST',
        ask,
        JSON.stringify({ token, decision: 'approve' }),
      );
      assert.equal(answered.status, 202, JSON.stringify(answered.body));
      assert.deepEqual(answered.body, { runId, answered: 'approve' });

      await until('the answer to settle', async () => {
        const state = await answerCardRun(h.options, h.mastra, 'GET', `/workflow-runs/${runId}`, '');
        return state.body.status === 'success';
      });
      assert.deepEqual(h.moves.map(move => move.stateName ?? move.stateId), ['In Progress', 'UAT', 'Complete']);

      // The token is one-time: the same answer again is refused.
      const again = await answerCardRun(h.options, h.mastra, 'POST', ask, JSON.stringify({ token, decision: 'approve' }));
      assert.equal(again.status, 409);
      assert.ok(String(again.body.error).includes('already answered'), String(again.body.error));
    } finally {
      await h.mastra.shutdown();
    }
  });

  it('hands back a run that is waiting for an answer instead of starting a second', async () => {
    const h = host({ revision: MERGE });
    const runId = runIdFor(['JUL-438'], new Date('2026-12-07T20:51:09Z'));
    try {
      await answerCardRun(h.options, h.mastra, 'POST', START_ROUTE, '{"cardId":"JUL-438"}');
      await until('the approval request', () => h.approvals.length === 1);
      const state = await h.mastra.getWorkflow('cardRun').getWorkflowRunById(runId);
      assert.equal(String(state?.status), 'suspended');

      const second = await answerCardRun(h.options, h.mastra, 'POST', START_ROUTE, '{"cardId":"JUL-438"}');
      assert.equal(second.status, 200, JSON.stringify(second.body));
      assert.deepEqual(second.body, { runId, reused: true });
    } finally {
      await h.mastra.shutdown();
    }
  });

  it('serves the same answers on its Unix socket', async () => {
    const h = host();
    const socketPath = join(h.root, 'mastra.sock');
    const server = await startCardRunServer({
      ...h.options,
      socketPath,
      // A group this machine may not have; the directory stays owner-only and the test still works.
      socketGroup: 'no-such-group',
    });
    try {
      const reply = await ask(socketPath, 'POST', START_ROUTE, '{"cardId":"JUL-439"}');
      assert.equal(reply.status, 202, JSON.stringify(reply.body));
      assert.equal(reply.body.runId, runIdFor(['JUL-439'], new Date('2026-12-07T20:51:09Z')));
      assert.equal(reply.body.reused, false);
      const missing = await ask(socketPath, 'GET', '/workflow-runs/no-such-run');
      assert.equal(missing.status, 404);
    } finally {
      await server.close();
    }
  });
});
