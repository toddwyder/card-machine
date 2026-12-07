// The card run workflow, hosted in the process that already serves the model proxy.
//
// Mission control runs as `card-view` and holds no key; a run starts as `card-machine` and starts
// units through sudo. The two meet on one Unix socket under /run/card-machine, which belongs to
// card-machine and card-view: only mission control can reach it, so only mission control can start
// a run, and only mission control can read a run's status back. No port is bound and no token is
// handed to the dashboard.
//
// The socket speaks four requests and nothing else:
//   POST /workflows/cardRun/start      {cardId} | {cardIds} | {cards} -> {runId, reused}
//   POST /workflow-runs/<runId>/resume {token, decision, note?}       -> {runId, answered}
//   GET  /workflow-runs/<runId>                                       -> {runId, status, result}
//   anything else                                                     -> 404
//
// A second Start for a card that already has a live run returns that run instead of starting a
// second one: the admission taken at takeover is what the owner's force-with-lease is pinned to.
// A run waiting for an answer counts as live, so a second Start reaches the same suspended run.

import { chmodSync, chownSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';

import { claimApproval } from './approval.ts';
import {
  CARD_EVIDENCE_ROOT,
  CARD_RUNS_ROOT,
  cardRunWorkflows,
  isCardId,
  runDirectoryFor,
  runIdFor,
  type CardOnRun,
  type CardRunDeps,
} from './card-run.ts';

export const DEFAULT_CARD_RUN_SOCKET = '/run/card-machine/mastra.sock';
/** The group mission control runs under; the socket directory is shared with it and nobody else. */
export const VIEW_GROUP = 'card-view';
export const START_ROUTE = '/workflows/cardRun/start';
export const RUN_ROUTE = '/workflow-runs/';
export const RESUME_SUFFIX = '/resume';
const BODY_LIMIT = 64 * 1024;
/** Statuses a run can be in and still be the answer to a Start for its cards. */
const LIVE_STATUSES = ['running', 'waiting', 'suspended', 'paused', 'pending'];

export interface CardRunServerOptions {
  socketPath?: string;
  /** The workflow store; a file so a run outlives a proxy restart. */
  statePath?: string;
  runsRoot?: string;
  evidenceRoot?: string;
  pstackFile?: string;
  rootPollMs?: number;
  deployPollMs?: number;
  deployPolls?: number;
  deps?: Partial<CardRunDeps>;
  socketGroup?: string;
  now?: () => Date;
}

export interface CardRunReply {
  status: number;
  body: Record<string, unknown>;
}

export interface CardRunServer {
  socketPath: string;
  mastra: Mastra;
  close: () => Promise<void>;
}

function statePathFor(options: CardRunServerOptions): string {
  const configured = options.statePath ?? process.env.CARD_RUN_STATE;
  if (configured) return configured;
  const home = process.env.HOME ?? '/home/card-machine';
  return join(home, '.local', 'state', 'card-machine', 'card-runs.db');
}

/** Build the Mastra instance that holds the run. Exported so a test can drive a run without a socket. */
export function createCardRunHost(options: CardRunServerOptions = {}): { mastra: Mastra; statePath: string } {
  const workflows = cardRunWorkflows(
    {
      runsRoot: options.runsRoot ?? CARD_RUNS_ROOT,
      evidenceRoot: options.evidenceRoot ?? CARD_EVIDENCE_ROOT,
      pstackFile: options.pstackFile,
      rootPollMs: options.rootPollMs,
      deployPollMs: options.deployPollMs,
      deployPolls: options.deployPolls,
    },
    options.deps,
  );
  const statePath = statePathFor(options);
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  const mastra = new Mastra({
    // Mastra resolves a nested loop by id from the same instance, so all three register together.
    workflows: { cardRun: workflows.cardRun, rootLoop: workflows.rootLoop, deployLoop: workflows.deployLoop },
    storage: new LibSQLStore({ id: 'card-machine-card-runs', url: `file:${statePath}` }),
    logger: false,
  });
  return { mastra, statePath };
}

function readAdmission(path: string): CardOnRun[] | null {
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as { cards?: unknown };
    if (!Array.isArray(parsed.cards)) return null;
    const cards: CardOnRun[] = [];
    for (const card of parsed.cards) {
      const entry = card as { identifier?: unknown; repo?: unknown; pullRequests?: unknown };
      if (typeof entry.identifier !== 'string') return null;
      cards.push({
        identifier: entry.identifier,
        repo: typeof entry.repo === 'string' ? entry.repo : '',
        pullRequests: Array.isArray(entry.pullRequests) ? entry.pullRequests.filter(item => typeof item === 'string') : [],
      });
    }
    return cards;
  } catch {
    return null;
  }
}

/**
 * The live run that already holds every one of these cards, if there is one. The run directory is
 * the record of what a run took over, and the store says whether it is still going: a run waiting
 * for an answer is still the run for its cards, so it must come back rather than start a second.
 */
async function liveRunFor(
  mastra: Mastra,
  runsRoot: string,
  cards: string[],
): Promise<string | null> {
  let directories: string[] = [];
  try {
    directories = readdirSync(runsRoot);
  } catch {
    return null;
  }
  for (const runId of directories) {
    const admission = readAdmission(join(runDirectoryFor(runId, runsRoot), 'admission.json'));
    if (!admission) continue;
    const held = new Set(admission.map(card => card.identifier));
    if (!cards.every(card => held.has(card))) continue;
    const state = await mastra.getWorkflow('cardRun').getWorkflowRunById(runId);
    if (state && LIVE_STATUSES.includes(String(state.status))) return runId;
  }
  return null;
}

function refusal(message: string): CardRunReply {
  return { status: 400, body: { error: message } };
}

/** The cards a Start asked for, or the sentence that refuses the request. */
export function cardsFrom(body: Record<string, unknown>): string[] | string {
  if (typeof body.pullRequestUrl === 'string') {
    return 'A bare pull-request Start needs the bare-PR run, which lands in a later PR.';
  }
  const list = Array.isArray(body.cards) ? body.cards : Array.isArray(body.cardIds) ? body.cardIds : null;
  const cards = list ?? (typeof body.cardId === 'string' ? [body.cardId] : null);
  if (!cards) return 'Start needs a card identifier (JUL-438).';
  if (cards.length === 0) return 'Start needs a card identifier (JUL-438).';
  const values: string[] = [];
  for (const card of cards) {
    if (typeof card !== 'string' || card.trim() === '') return 'Start needs a card identifier (JUL-438).';
    values.push(card.trim());
  }
  for (const value of values) {
    if (!isCardId(value)) return `"${value}" is not a card identifier (JUL-438).`;
  }
  return values;
}

function parseBody(raw: string): Record<string, unknown> | null {
  if (raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The whole API, as a function of method, path and body: no socket, so the tests can call it. */
export async function answerCardRun(
  options: CardRunServerOptions,
  mastra: Mastra,
  method: string,
  path: string,
  raw: string,
): Promise<CardRunReply> {
  const runsRoot = options.runsRoot ?? CARD_RUNS_ROOT;

  if (method === 'POST' && path.startsWith(RUN_ROUTE)) {
    const rest = path.slice(RUN_ROUTE.length);
    const cut = rest.lastIndexOf(RESUME_SUFFIX);
    const runId = cut === -1 ? '' : rest.slice(0, cut);
    if (runId === '' || runId.includes('/') || rest.slice(cut) !== RESUME_SUFFIX) {
      return { status: 404, body: { error: 'not found' } };
    }
    const body = parseBody(raw);
    if (!body) return refusal('A resume needs a JSON object.');
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const decision = typeof body.decision === 'string' ? body.decision.trim() : '';
    const note = typeof body.note === 'string' ? body.note : undefined;
    if (token === '') return refusal('A resume needs the token from the approval request.');
    const runDirectory = runDirectoryFor(runId, runsRoot);
    try {
      claimApproval(runDirectory, token, decision, (options.now ?? (() => new Date()))());
    } catch (error) {
      return { status: 409, body: { error: error instanceof Error ? error.message : String(error) } };
    }
    try {
      const run = await mastra.getWorkflow('cardRun').createRun({ runId });
      await run.resumeAsync({ step: 'awaitApproval', resumeData: { decision, note } });
    } catch (error) {
      return { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
    }
    return { status: 202, body: { runId, answered: decision } };
  }

  if (method === 'GET' && path.startsWith(RUN_ROUTE)) {
    const runId = path.slice(RUN_ROUTE.length);
    if (runId === '' || runId.includes('/')) return { status: 404, body: { error: 'not found' } };
    const state = await mastra.getWorkflow('cardRun').getWorkflowRunById(runId);
    if (!state) return { status: 404, body: { error: `No run ${runId}.` } };
    return {
      status: 200,
      body: { runId: state.runId, status: state.status, result: state.result ?? null, error: state.error ?? null },
    };
  }

  if (method !== 'POST' || path !== START_ROUTE) return { status: 404, body: { error: 'not found' } };

  const body = parseBody(raw);
  if (!body) return refusal('Start needs a JSON object.');
  const cards = cardsFrom(body);
  if (typeof cards === 'string') return refusal(cards);

  const reused = await liveRunFor(mastra, runsRoot, cards);
  if (reused) return { status: 200, body: { runId: reused, reused: true } };

  const runId = runIdFor(cards, (options.now ?? (() => new Date()))());
  try {
    const run = await mastra.getWorkflow('cardRun').createRun({ runId });
    await run.startAsync({ inputData: { cards, runId } });
  } catch (error) {
    return { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
  }
  return { status: 202, body: { runId, reused: false } };
}

function groupIdOf(name: string): number | null {
  let text = '';
  try {
    text = readFileSync('/etc/group', 'utf8');
  } catch {
    return null;
  }
  for (const line of text.split('\n')) {
    const fields = line.split(':');
    if (fields.length < 3 || fields[0] !== name) continue;
    const gid = Number(fields[2]);
    return Number.isInteger(gid) ? gid : null;
  }
  return null;
}

/**
 * The socket directory is shared with mission control and with nothing else. systemd makes it
 * owned by this service's user (RuntimeDirectory=card-machine); the group is handed over here,
 * because systemd would otherwise make the whole service run as card-view and every run directory
 * writable by the dashboard.
 */
function prepareSocketDirectory(directory: string, group: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o750 });
  const gid = groupIdOf(group);
  if (gid === null) return;
  try {
    chownSync(directory, -1, gid);
    chmodSync(directory, 0o2750);
  } catch (error) {
    console.error(`The card run socket directory ${directory} stays owner-only: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** True when something is already listening on the socket; a file left by a stopped process is not. */
function answersOn(socketPath: string): Promise<boolean> {
  return new Promise(resolve => {
    const client = createConnection(socketPath);
    client.once('connect', () => {
      client.destroy();
      resolve(true);
    });
    client.once('error', () => resolve(false));
  });
}

async function listen(server: ReturnType<typeof createServer>, socketPath: string): Promise<void> {
  const attempt = (): Promise<void> =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => resolve());
    });
  try {
    await attempt();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    // A socket file outlives the process that made it. Move the dead one aside and take the name;
    // if something still answers, this host must not take it away from a live one.
    if (await answersOn(socketPath)) throw new Error(`${socketPath} already has a listener.`);
    renameSync(socketPath, `${socketPath}.stale`);
    await attempt();
  }
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk as Buffer);
    size += bytes.length;
    if (size > BODY_LIMIT) throw new Error('The Start body is too large.');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Start the workflow host on its Unix socket. Mission control is the only caller that can reach it. */
export async function startCardRunServer(options: CardRunServerOptions = {}): Promise<CardRunServer> {
  const socketPath = options.socketPath ?? process.env.CARD_RUN_SOCKET ?? DEFAULT_CARD_RUN_SOCKET;
  const { mastra } = createCardRunHost(options);
  prepareSocketDirectory(dirname(socketPath), options.socketGroup ?? VIEW_GROUP);

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const path = (request.url ?? '/').split('?')[0] ?? '/';
      let reply: CardRunReply;
      try {
        reply = await answerCardRun(options, mastra, request.method ?? 'GET', path, await readBody(request));
      } catch (error) {
        reply = { status: 400, body: { error: error instanceof Error ? error.message : String(error) } };
      }
      response.writeHead(reply.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(`${JSON.stringify(reply.body)}\n`);
    })();
  });

  await listen(server, socketPath);
  // The mode is not guaranteed by listen(), and the group is what lets mission control in.
  chmodSync(socketPath, 0o660);

  return {
    socketPath,
    mastra,
    close: async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await mastra.shutdown();
    },
  };
}
