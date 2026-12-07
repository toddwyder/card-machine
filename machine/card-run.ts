// One card run, as a stock Mastra workflow. Mission control starts it; nothing else can.
//
// The graph is `prepare → startRoot → [root loop] → readMerged → [deploy loop] → cleanup →
// awaitApproval`. The run ends when the approval request goes out, not when a person answers: the
// request is delivered, the run suspends, and an answer later finishes it (Approve) or undoes the
// merge as a revert pull request (Reject).
// Everything a step touches outside this process — the models file, Linear, systemd, the live
// deploy — arrives through the `CardRunDeps` seam, so the workflow's tests drive every branch
// without a box underneath them.
//
// What this file deliberately does not do: delete anything, move a card in Linear, merge a pull
// request, or open a janitor session. Those belong to later PRs in the rebuild. `cleanup` copies
// the run's evidence out, reads it back against its manifest, and stops this run's own units.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createStep, createWorkflow } from '@mastra/core/workflows';

import {
  approvalMessage,
  approvalTokenHash,
  approvalUrls,
  mintApprovalToken,
  readApprovalChannel,
  readHandoff,
  writeApprovalRecord,
  type ApprovalRequest,
  type ApprovalSent,
} from './approval.ts';
import { commentOnCard, moveCard, readCardNow } from './linear-card.ts';
import { admitModelsFile, pstackModelsFile, resolveRoleModel, type Admission } from './models.ts';
import { cardOpenPullRequests } from './pull-request-lookup.ts';
import { revertMerge } from './revert.ts';
import {
  listRunUnits,
  probeUnit,
  settingsForUnit,
  startUnit,
  stopUnit,
  unitName,
  type StartUnitInput,
  type UnitProbe,
} from './unit-runner.ts';

export const CARD_RUNS_ROOT = '/srv/card-runs';
export const CARD_EVIDENCE_ROOT = '/srv/card-evidence';
export const MACHINE_MARKER = 'MADE-BY-MACHINE.json';
export const PLAYBOOK = '/home/ubuntu/home/.agents/skills/poteto-mode/playbooks/autopilot-full.md';
export const DEFAULT_DEPLOY_POLL_MS = 15_000;
export const DEFAULT_DEPLOY_POLLS = 240;
export const DEFAULT_ROOT_POLL_MS = 15_000;

const HERE = dirname(fileURLToPath(import.meta.url));

export interface CardRunConfig {
  /** Fixed run id; the workflow takes one in its input, and derives it from the cards otherwise. */
  runId?: string;
  runsRoot?: string;
  evidenceRoot?: string;
  pstackFile?: string;
  playbook?: string;
  /** Root's model when the models file line is not to be used. */
  rootModel?: string;
  rootPollMs?: number;
  deployPollMs?: number;
  deployPolls?: number;
}

export interface CardOnRun {
  identifier: string;
  repo: string;
  /** Open pull requests attached to the card at takeover. One at most. */
  pullRequests: string[];
  /** The card's state when the run took it over; Reject puts it back here. */
  startingStateId?: string;
  startingStateName?: string;
}

export interface AdmissionBinding {
  runId: string;
  cards: CardOnRun[];
  modelsFile: string;
  modelsDigest: string;
  rootModel: string;
  takenAt: string;
}

export interface CardRunDeps {
  now: () => Date;
  readModels: (file: string) => Admission;
  findPullRequests: (identifier: string) => Promise<string[]>;
  repoFor: (identifier: string) => string | null;
  exists: (path: string) => boolean;
  readdir: (path: string) => string[];
  statFile: (path: string) => { isDirectory: () => boolean };
  mkdirp: (path: string, mode?: number) => void;
  readFile: (path: string) => string;
  writeFile: (path: string, contents: string) => void;
  copyFile: (from: string, to: string) => void;
  hashFile: (path: string) => string;
  settings: (runDirectory: string, unit: string, model: string) => { path: string; hash: string };
  startUnit: (input: StartUnitInput) => void;
  stopUnit: (unit: string) => void;
  listUnits: (runId: string) => string[];
  probeUnit: (input: { unit: string; runDirectory: string }) => UnitProbe;
  fetchRevision: () => Promise<string>;
  rootCommand: () => string[];
  readCard: (identifier: string) => Promise<{ stateId: string; stateName: string }>;
  moveCard: (identifier: string, target: { stateName?: string; stateId?: string }) => Promise<{ stateId: string; stateName: string }>;
  commentCard: (identifier: string, body: string) => Promise<void>;
  sendApproval: (input: { request: ApprovalRequest; runDirectory: string }) => Promise<ApprovalSent>;
  revertMerge: (input: { repo: string; mergeSha: string; mergePullRequest: string }) => Promise<{ pullRequest: string }>;
  liveAddressFor: (repo: string) => string;
}

// ---------------------------------------------------------------------------------------------
// Pure pieces. These carry the decisions, so the tests pin behaviour without touching a disk or a
// unit. Every parser is by hand: the repository forbids regular expressions.

/** `JUL-438`: the only card identifier shape this machine accepts. */
export function isCardId(value: string): boolean {
  if (!value.startsWith('JUL-')) return false;
  const digits = value.slice(4);
  if (digits.length === 0 || digits.length > 6) return false;
  for (const character of digits) {
    if (character < '0' || character > '9') return false;
  }
  return true;
}

function two(value: number): string {
  return value < 10 ? `0${value}` : `${value}`;
}

/** Safe inside a systemd unit name: `<yyyymmdd>-<hhmm>-<card>[-queue<n>]`. */
export function runIdFor(cards: string[], now: Date): string {
  const first = cards[0] ?? '';
  if (!isCardId(first)) throw new Error(`"${first}" is not a card identifier (JUL-438).`);
  const stamp = `${now.getUTCFullYear()}${two(now.getUTCMonth() + 1)}${two(now.getUTCDate())}`;
  const clock = `${two(now.getUTCHours())}${two(now.getUTCMinutes())}`;
  const head = `${stamp}-${clock}-${first.toLowerCase()}`;
  return cards.length > 1 ? `${head}-queue${cards.length}` : head;
}

export function runDirectoryFor(runId: string, root = CARD_RUNS_ROOT): string {
  return join(root, runId);
}

export function evidenceDirectoryFor(runId: string, root = CARD_EVIDENCE_ROOT): string {
  return join(root, runId);
}

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The proof the cleanup session checks: this directory was made by the machine, for this run. */
export function machineMarker(runId: string, units: string[], at: Date): Record<string, unknown> {
  return { runId, createdBy: 'card-machine', createdAt: at.toISOString(), units };
}

export function admissionBinding(input: {
  runId: string;
  cards: CardOnRun[];
  modelsFile: string;
  modelsText: string;
  rootModel: string;
  at: Date;
}): AdmissionBinding {
  return {
    runId: input.runId,
    cards: input.cards,
    modelsFile: input.modelsFile,
    modelsDigest: sha256(input.modelsText),
    rootModel: input.rootModel,
    takenAt: input.at.toISOString(),
  };
}

/**
 * A card with more than one open pull request is refused: the run would not know which head it is
 * verifying, and a verdict on the wrong head is worse than no verdict.
 */
export function admissionRefusal(cards: CardOnRun[], admission: Admission): string | null {
  if (!admission.accepted) return `The models file is refused: ${admission.refusals.join(' ')}`;
  if (cards.length === 0) return 'A card run needs at least one card.';
  for (const card of cards) {
    if (!isCardId(card.identifier)) return `"${card.identifier}" is not a card identifier (JUL-438).`;
    if (card.repo === '') return `Card ${card.identifier} maps to no repository.`;
    if (card.pullRequests.length > 1) {
      return `Card ${card.identifier} has ${card.pullRequests.length} open pull requests; a run takes over at most one.`;
    }
  }
  return null;
}

/** The deploy is live when the revision it serves is the merge commit. */
export function deployConfirmed(mergeSha: string, revision: string): boolean {
  return mergeSha.length > 0 && revision === mergeSha;
}

/** Every file under `root`, as paths relative to it — the manifest's own naming. */
export function listFiles(root: string, deps: Pick<CardRunDeps, 'readdir' | 'statFile'>): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const name of deps.readdir(directory)) {
      const path = join(directory, name);
      if (deps.statFile(path).isDirectory()) walk(path);
      else found.push(relative(root, path));
    }
  };
  walk(root);
  found.sort();
  return found;
}

/** SQLite, DuckDB and their sidecars are live state, not evidence: a copy of one is half a file. */
export function isEvidenceFile(path: string): boolean {
  for (const suffix of ['.db', '.db-wal', '.db-shm', '.duckdb', '.duckdb-wal', '.duckdb-shm']) {
    if (path.endsWith(suffix)) return false;
  }
  return true;
}

export interface ManifestEntry {
  path: string;
  sha256: string;
}

/** Which files did not come out the way they went in. An empty list is the only pass. */
export function manifestDifferences(expected: ManifestEntry[], actual: ManifestEntry[]): string[] {
  const byPath = new Map(actual.map(entry => [entry.path, entry.sha256]));
  const differences: string[] = [];
  for (const entry of expected) {
    const copied = byPath.get(entry.path);
    if (copied === undefined) differences.push(`${entry.path}: missing`);
    else if (copied !== entry.sha256) differences.push(`${entry.path}: changed`);
  }
  return differences;
}

export function kickoff(cards: CardOnRun[], playbook: string): string {
  const list = cards.map(card => card.identifier).join(', ');
  return [
    `Read ${playbook} before anything else.`,
    '',
    `This run takes over ${list}.`,
    'The run directory holds MADE-BY-MACHINE.json and admission.json; write nothing outside it.',
    'Stop when every pull request is merged, parked at a recorded operator gate, or held by an operator stop.',
  ].join('\n');
}

/**
 * The merge commit this run recorded. `decisions.tsv` is a table of tab-separated fields; the last
 * line that carries a 40-character hexadecimal field is the newest merge.
 */
export function mergeShaFrom(decisions: string): string | null {
  const lines = decisions.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    for (const field of (lines[index] ?? '').split('\t')) {
      const candidate = field.trim().toLowerCase();
      if (candidate.length !== 40) continue;
      let hexadecimal = true;
      for (const character of candidate) {
        if (!'0123456789abcdef'.includes(character)) hexadecimal = false;
      }
      if (hexadecimal) return candidate;
    }
  }
  return null;
}

export function repoSlugMap(): Record<string, string> {
  const file = join(HERE, 'repos.json');
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { repos: { slug: string; linearTeamKey: string }[] };
  const byTeam: Record<string, string> = {};
  for (const repo of parsed.repos) byTeam[repo.linearTeamKey] = repo.slug;
  return byTeam;
}

/** Each repository's live address, from `repos.json`: where Todd goes to see the change. */
export function repoAddressMap(): Record<string, string> {
  const file = join(HERE, 'repos.json');
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { repos: { slug: string; liveAddress?: string }[] };
  const bySlug: Record<string, string> = {};
  for (const repo of parsed.repos) {
    if (repo.liveAddress) bySlug[repo.slug] = repo.liveAddress;
  }
  return bySlug;
}

/** The Linear key the mastra service carries as a systemd credential. */
export function readLinearKey(environment = process.env): string | null {
  const directory = environment.CREDENTIALS_DIRECTORY;
  if (directory) {
    try {
      const value = readFileSync(join(directory, 'linear-token'), 'utf8').trim();
      if (value) return value;
    } catch {
      // Fall through to the environment.
    }
  }
  return environment.LINEAR_API_KEY?.trim() || null;
}

// ---------------------------------------------------------------------------------------------
// Default dependencies. Tests replace every one of them; the box uses these.

export function defaultDeps(): CardRunDeps {
  const byTeam = repoSlugMap();
  const bySlug = repoAddressMap();
  const linearKey = (): string => {
    const apiKey = readLinearKey();
    if (!apiKey) throw new Error('The Linear key is missing: no linear-token credential and no LINEAR_API_KEY.');
    return apiKey;
  };
  return {
    now: () => new Date(),
    readModels: file => admitModelsFile(file),
    findPullRequests: identifier => {
      const apiKey = readLinearKey();
      if (!apiKey) throw new Error('The Linear key is missing: no linear-token credential and no LINEAR_API_KEY.');
      return cardOpenPullRequests(identifier, { apiKey });
    },
    repoFor: identifier => byTeam[identifier.split('-')[0] ?? ''] ?? null,
    exists: path => existsSync(path),
    readdir: path => readdirSync(path),
    statFile: path => statSync(path),
    mkdirp: (path, mode) => {
      mkdirSync(path, { recursive: true, mode });
    },
    readFile: path => readFileSync(path, 'utf8'),
    writeFile: (path, contents) => writeFileSync(path, contents, 'utf8'),
    copyFile: (from, to) => copyFileSync(from, to),
    hashFile: path => sha256(readFileSync(path)),
    settings: (runDirectory, unit, model) => {
      const written = settingsForUnit(runDirectory, unit, [model]);
      const bytes = readFileSync(written.path);
      return { path: written.path, hash: sha256(bytes) };
    },
    startUnit: input => startUnit(input),
    stopUnit: unit => stopUnit(unit),
    listUnits: runId => listRunUnits(runId),
    probeUnit: input => probeUnit(input),
    fetchRevision: async () => {
      const reply = await fetch('http://127.0.0.1:4477/revision');
      const body = (await reply.json()) as { revision?: unknown };
      return typeof body.revision === 'string' ? body.revision : 'unknown';
    },
    rootCommand: () => [process.execPath, resolve(HERE, 'root-host.ts')],
    readCard: identifier => readCardNow(identifier, { apiKey: linearKey() }),
    moveCard: (identifier, target) => moveCard(identifier, target, { apiKey: linearKey() }),
    commentCard: (identifier, body) => commentOnCard(identifier, body, { apiKey: linearKey() }),
    sendApproval: async ({ request, runDirectory }) => {
      const channel = readApprovalChannel();
      const message = approvalMessage(request);
      if (channel.name === 'run-log') {
        const path = join(runDirectory, 'store', 'approval-request.md');
        mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
        writeFileSync(path, message, 'utf8');
        return { channel: 'run-log', destinations: [path] };
      }
      const directory = channel.directory as string;
      mkdirSync(directory, { recursive: true, mode: 0o750 });
      const path = join(directory, `${request.runId}-approval.md`);
      writeFileSync(path, message, 'utf8');
      return { channel: 'file', destinations: [path] };
    },
    revertMerge: input => revertMerge(input),
    liveAddressFor: repo => bySlug[repo] ?? '',
  };
}

// ---------------------------------------------------------------------------------------------
// Schemas. A step's output is the next step's input, so each one widens what came before it.

/** What mission control sends: the cards, and the run id it already reserved for them. */
const runInputSchema = z.object({
  cards: z.array(z.string()),
  runId: z.string().optional(),
});

const cardSchema = z.object({
  identifier: z.string(),
  repo: z.string(),
  pullRequests: z.array(z.string()),
  startingStateId: z.string().optional(),
  startingStateName: z.string().optional(),
});

const preparedSchema = z.object({
  runId: z.string(),
  cards: z.array(cardSchema),
  runDirectory: z.string(),
  evidenceDirectory: z.string(),
  modelsFile: z.string(),
  modelsDigest: z.string(),
  rootModel: z.string(),
  rootUnit: z.string(),
});

const rootSchema = preparedSchema.extend({
  rootSettled: z.boolean(),
});

const mergedSchema = rootSchema.extend({
  repo: z.string(),
  mergeSha: z.string(),
});

/** What the deploy loop carries between iterations: everything above plus where the probe got to. */
const pollSchema = mergedSchema.extend({
  revision: z.string(),
  done: z.boolean(),
  polls: z.number(),
});

const loopInputSchema = mergedSchema.extend({
  revision: z.string().optional(),
  done: z.boolean().optional(),
  polls: z.number().optional(),
});

const cleanedSchema = mergedSchema.extend({
  revision: z.string(),
  evidenceFiles: z.array(z.string()),
  unitsStopped: z.array(z.string()),
  manifest: z.array(z.object({ path: z.string(), sha256: z.string() })),
});

/** The run after a person answered: which answer, and the revert pull request when he rejected. */
const answeredSchema = cleanedSchema.extend({
  decision: z.string(),
  note: z.string(),
  revertPullRequest: z.string(),
});

export interface CardRunOutput {
  runId: string;
  evidenceDirectory: string;
  evidenceFiles: string[];
  unitsStopped: string[];
  manifest: ManifestEntry[];
}

// ---------------------------------------------------------------------------------------------

function buildCardRun(config: CardRunConfig, overrides: Partial<CardRunDeps> = {}) {
  const deps: CardRunDeps = { ...defaultDeps(), ...overrides };
  const runsRoot = config.runsRoot ?? CARD_RUNS_ROOT;
  const evidenceRoot = config.evidenceRoot ?? CARD_EVIDENCE_ROOT;
  const playbook = config.playbook ?? PLAYBOOK;
  const rootPollMs = config.rootPollMs ?? DEFAULT_ROOT_POLL_MS;
  const deployPollMs = config.deployPollMs ?? DEFAULT_DEPLOY_POLL_MS;
  const deployPolls = config.deployPolls ?? DEFAULT_DEPLOY_POLLS;
  const modelsFile = config.pstackFile ?? pstackModelsFile();

  // -- prepare ---------------------------------------------------------------------------------
  const prepare = createStep({
    id: 'prepare',
    description: 'Read the models file, admit the cards, and write the run directory.',
    inputSchema: runInputSchema,
    outputSchema: preparedSchema,
    execute: async ({ inputData }) => {
      const at = deps.now();
      const runId = inputData.runId ?? config.runId ?? runIdFor(inputData.cards, at);
      const runDirectory = runDirectoryFor(runId, runsRoot);

      const admission = deps.readModels(modelsFile);
      const rootModel = config.rootModel ?? resolveRoleModel(admission.roles, 'judgment and prose');
      const cards: CardOnRun[] = [];
      for (const identifier of inputData.cards) {
        const repo = deps.repoFor(identifier);
        const pullRequests = repo ? await deps.findPullRequests(identifier) : [];
        const card: CardOnRun = { identifier, repo: repo ?? '', pullRequests };
        if (repo) {
          const state = await deps.readCard(identifier);
          card.startingStateId = state.stateId;
          card.startingStateName = state.stateName;
        }
        cards.push(card);
      }

      const refusal = admissionRefusal(cards, admission);
      if (refusal) throw new Error(refusal);
      if (!rootModel) throw new Error(`The models file names no "judgment and prose" line for Root.`);

      // A second Start for one run id must not write over the first: the admission taken at
      // takeover is what the owner's force-with-lease is pinned to.
      if (deps.exists(join(runDirectory, 'admission.json'))) {
        throw new Error(`${runId} already holds an admission; Start must return that live run instead.`);
      }

      const rootUnit = unitName(runId, 'root');
      const binding = admissionBinding({
        runId,
        cards,
        modelsFile,
        modelsText: deps.readFile(modelsFile),
        rootModel,
        at,
      });

      deps.mkdirp(runDirectory, 0o750);
      for (const name of ['store', 'verdicts', 'agents']) deps.mkdirp(join(runDirectory, name), 0o750);

      deps.writeFile(join(runDirectory, MACHINE_MARKER), `${JSON.stringify(machineMarker(runId, [rootUnit], at), null, 2)}\n`);
      for (const card of cards) {
        if (card.repo === '') continue;
        try {
          await deps.moveCard(card.identifier, { stateName: 'In Progress' });
        } catch (error) {
          // No admission was written, so the card is not held: Start can take it again.
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`The run could not move ${card.identifier} to In Progress: ${reason}`);
        }
      }
      deps.writeFile(join(runDirectory, 'admission.json'), `${JSON.stringify(binding, null, 2)}\n`);
      deps.writeFile(join(runDirectory, 'kickoff.md'), `${kickoff(cards, playbook)}\n`);

      return {
        runId,
        cards,
        runDirectory,
        evidenceDirectory: evidenceDirectoryFor(runId, evidenceRoot),
        modelsFile,
        modelsDigest: binding.modelsDigest,
        rootModel,
        rootUnit,
      };
    },
  });

  // -- autopilotRoot ---------------------------------------------------------------------------
  // Root runs in its own unit, under its own Unix user, writing into the run directory. The
  // workflow does not sit in the model loop; it starts the unit and reads its real side effects.
  const startRootStep = createStep({
    id: 'startRoot',
    description: 'Start Root as its own unit, with the settings and config the host reads.',
    inputSchema: preparedSchema,
    outputSchema: preparedSchema,
    execute: async ({ inputData }) => {
      const settings = deps.settings(inputData.runDirectory, inputData.rootUnit, inputData.rootModel);
      const agentDirectory = join(inputData.runDirectory, 'agents', inputData.rootUnit);
      deps.mkdirp(agentDirectory, 0o750);
      const configPath = join(agentDirectory, 'root-host-config.json');
      deps.writeFile(
        configPath,
        `${JSON.stringify(
          {
            runId: inputData.runId,
            agentId: inputData.rootUnit,
            model: inputData.rootModel,
            runDirectory: join(inputData.runDirectory, 'store'),
            settingsPath: settings.path,
            settingsSha256: settings.hash,
            promptPath: playbook,
            socketPath: join(inputData.runDirectory, 'run-tools.sock'),
            pstackFile: inputData.modelsFile,
            holdPath: join(inputData.runDirectory, 'store', 'hold.json'),
            ownerEventsPath: join(inputData.runDirectory, 'store', 'owner-events.jsonl'),
          },
          null,
          2,
        )}\n`,
      );

      deps.startUnit({
        role: 'root',
        unit: inputData.rootUnit,
        home: join(agentDirectory, 'home'),
        command: [...deps.rootCommand(), '--config', configPath],
      });
      return inputData;
    },
  });

  const rootProbe = createStep({
    id: 'rootProbe',
    description: 'Ask systemd whether Root is still working.',
    inputSchema: preparedSchema,
    outputSchema: rootSchema,
    execute: async ({ inputData }) => {
      const probe = deps.probeUnit({ unit: inputData.rootUnit, runDirectory: inputData.runDirectory });
      return { ...inputData, rootSettled: !probe.active };
    },
  });

  const rootLoop = createWorkflow({
    id: 'rootLoop',
    inputSchema: preparedSchema,
    outputSchema: rootSchema,
  })
    .sleep(rootPollMs)
    .then(rootProbe)
    .commit();

  // -- awaitDeploy -----------------------------------------------------------------------------
  const readMerged = createStep({
    id: 'readMerged',
    description: 'Read the merge commit this run recorded.',
    inputSchema: rootSchema,
    outputSchema: mergedSchema,
    execute: async ({ inputData }) => {
      const decisions = join(inputData.runDirectory, 'store', 'decisions.tsv');
      const mergeSha = deps.exists(decisions) ? mergeShaFrom(deps.readFile(decisions)) : null;
      if (!mergeSha) throw new Error(`Run ${inputData.runId} recorded no merge commit in store/decisions.tsv.`);
      const repo = inputData.cards[0]?.repo ?? '';
      if (repo === '') throw new Error(`Run ${inputData.runId} has no repository to watch a deploy on.`);
      return { ...inputData, repo, mergeSha };
    },
  });

  const deployProbe = createStep({
    id: 'deployProbe',
    description: 'Ask the live deployment which commit it is serving.',
    inputSchema: loopInputSchema,
    outputSchema: pollSchema,
    execute: async ({ inputData }) => {
      const revision = await deps.fetchRevision();
      const polls = (inputData.polls ?? 0) + 1;
      return {
        ...inputData,
        revision,
        polls,
        done: deployConfirmed(inputData.mergeSha, revision),
      };
    },
  });

  const deployLoop = createWorkflow({
    id: 'deployLoop',
    inputSchema: loopInputSchema,
    outputSchema: pollSchema,
  })
    .sleep(deployPollMs)
    .then(deployProbe)
    .commit();

  const confirmDeploy = createStep({
    id: 'confirmDeploy',
    description: 'Refuse the run when the deploy never served the merge commit.',
    inputSchema: loopInputSchema,
    outputSchema: cleanedSchema,
    execute: async ({ inputData }) => {
      if (!inputData.done) {
        throw new Error(
          `The deploy never served ${inputData.mergeSha}: after ${inputData.polls ?? 0} checks the live revision was ${inputData.revision ?? 'unknown'}.`,
        );
      }
      return { ...inputData, revision: inputData.revision ?? '', evidenceFiles: [], unitsStopped: [], manifest: [] };
    },
  });

  // -- cleanup ---------------------------------------------------------------------------------
  const cleanup = createStep({
    id: 'cleanup',
    description: 'Copy the run evidence out, read it back against its manifest, then stop this run’s units.',
    inputSchema: cleanedSchema,
    outputSchema: cleanedSchema,
    execute: async ({ inputData }) => {
      const files = listFiles(inputData.runDirectory, deps).filter(isEvidenceFile);
      const expected: ManifestEntry[] = files.map(path => ({
        path,
        sha256: deps.hashFile(join(inputData.runDirectory, path)),
      }));

      deps.mkdirp(inputData.evidenceDirectory, 0o750);
      for (const entry of expected) {
        const target = join(inputData.evidenceDirectory, entry.path);
        deps.mkdirp(dirname(target), 0o750);
        deps.copyFile(join(inputData.runDirectory, entry.path), target);
      }
      deps.writeFile(join(inputData.evidenceDirectory, 'manifest.json'), `${JSON.stringify(expected, null, 2)}\n`);

      const copied: ManifestEntry[] = files.map(path => ({
        path,
        sha256: deps.hashFile(join(inputData.evidenceDirectory, path)),
      }));
      const differences = manifestDifferences(expected, copied);
      if (differences.length > 0) {
        // Nothing is stopped and nothing is removed: a half-copied run is still the only copy.
        throw new Error(`The evidence copy did not read back: ${differences.join(', ')}`);
      }

      const unitsStopped: string[] = [];
      for (const unit of deps.listUnits(inputData.runId)) {
        deps.stopUnit(unit);
        unitsStopped.push(unit);
      }

      return { ...inputData, evidenceFiles: files, unitsStopped, manifest: expected };
    },
  });

  // -- awaitApproval ---------------------------------------------------------------------------
  // The run's measurable end: the request goes out, then the run suspends with no time limit.
  // Approve completes the card; Reject puts the note on the card, opens the revert pull request,
  // and returns the card to the state it was in when the run took it over.
  const awaitApproval = createStep({
    id: 'awaitApproval',
    description: 'Send the approval request and wait for the answer, then finish or undo the change.',
    inputSchema: cleanedSchema,
    outputSchema: answeredSchema,
    suspendSchema: z.object({
      approveUrl: z.string(),
      rejectUrl: z.string(),
      channel: z.string(),
    }),
    resumeSchema: z.object({
      decision: z.string(),
      note: z.string().optional(),
    }),
    execute: async ({ inputData, resumeData, suspend }) => {
      const card = inputData.cards[0];
      if (!card) throw new Error(`Run ${inputData.runId} has no card to ask about.`);

      if (resumeData) {
        const decision = resumeData.decision;
        if (decision !== 'approve' && decision !== 'reject') {
          throw new Error(`An approval answer is "approve" or "reject", not "${decision}".`);
        }
        if (decision === 'approve') {
          await deps.moveCard(card.identifier, { stateName: 'Complete' });
          await deps.commentCard(
            card.identifier,
            `Approved ${inputData.runId}: ${inputData.repo} at ${inputData.mergeSha} is live at ${deps.liveAddressFor(inputData.repo)}.`,
          );
          return { ...inputData, decision, note: resumeData.note ?? '', revertPullRequest: '' };
        }

        const note = resumeData.note?.trim() || 'no note given';
        await deps.commentCard(card.identifier, `Rejected ${inputData.runId}: ${note}`);
        let revertPullRequest = '';
        try {
          const reverted = await deps.revertMerge({
            repo: inputData.repo,
            mergeSha: inputData.mergeSha,
            mergePullRequest: card.pullRequests[0] ?? '',
          });
          revertPullRequest = reverted.pullRequest;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          await deps.commentCard(card.identifier, `The revert could not be made for ${inputData.mergeSha}: ${reason}`);
          throw error;
        }
        await deps.moveCard(
          card.identifier,
          card.startingStateId ? { stateId: card.startingStateId } : { stateName: card.startingStateName ?? 'Ready' },
        );
        await deps.commentCard(card.identifier, `The revert is open for review: ${revertPullRequest}`);
        return { ...inputData, decision, note, revertPullRequest };
      }

      const liveAddress = deps.liveAddressFor(inputData.repo);
      if (liveAddress === '') {
        throw new Error(`The run has no live address for ${inputData.repo}; repos.json names none.`);
      }
      const token = mintApprovalToken();
      const urls = approvalUrls(liveAddress, inputData.runId, token);
      const request: ApprovalRequest = {
        runId: inputData.runId,
        card: card.identifier,
        repo: inputData.repo,
        pullRequest: card.pullRequests[0] ?? '',
        mergeSha: inputData.mergeSha,
        liveAddress,
        handoff: readHandoff(inputData.runDirectory),
        approveUrl: urls.approveUrl,
        rejectUrl: urls.rejectUrl,
      };
      const sent = await deps.sendApproval({ request, runDirectory: inputData.runDirectory });
      writeApprovalRecord(inputData.runDirectory, {
        runId: inputData.runId,
        card: card.identifier,
        tokenHash: approvalTokenHash(token),
        sentAt: deps.now().toISOString(),
        channel: sent.channel,
        destinations: sent.destinations,
      });
      await deps.moveCard(card.identifier, { stateName: 'UAT' });

      await suspend({ approveUrl: urls.approveUrl, rejectUrl: urls.rejectUrl, channel: sent.channel });
      return { ...inputData, decision: '', note: '', revertPullRequest: '' };
    },
  });

  const run = createWorkflow({
    id: 'cardRun',
    inputSchema: runInputSchema,
    outputSchema: answeredSchema,
  })
    .then(prepare)
    .then(startRootStep)
    .dountil(rootLoop, async ({ getStepResultAsync }) => {
      const last = (await getStepResultAsync('rootLoop').catch(() => null)) as { rootSettled?: boolean } | null;
      return last?.rootSettled === true;
    })
    .then(readMerged)
    .dountil(deployLoop, async ({ getStepResultAsync, iterationCount }) => {
      const last = (await getStepResultAsync('deployLoop').catch(() => null)) as { done?: boolean; revision?: string } | null;
      if (last?.done === true) return true;
      if (iterationCount >= deployPolls) {
        throw new Error(
          `The deploy never served the merge commit: after ${iterationCount} checks the live revision was ${last?.revision ?? 'unknown'}.`,
        );
      }
      return false;
    })
    .then(confirmDeploy)
    .then(cleanup)
    .then(awaitApproval)
    .commit();

  return { cardRun: run, rootLoop, deployLoop };
}

/** The card run workflow on its own, for a caller that registers its nested loops another way. */
export function cardRun(config: CardRunConfig, overrides: Partial<CardRunDeps> = {}) {
  return buildCardRun(config, overrides).cardRun;
}

/**
 * Every workflow a host must register: the run itself plus the two loop bodies it nests. Mastra
 * resolves a nested workflow by id from the same instance, so all three go in together.
 */
export function cardRunWorkflows(config: CardRunConfig, overrides: Partial<CardRunDeps> = {}) {
  return buildCardRun(config, overrides);
}
