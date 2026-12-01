// The process that runs one card.
//
// Start launches this outside mission control so the card does not die with the screen that
// started it: mission control restarts whenever the dashboard is rebuilt, and a session living
// inside it was killed mid-sentence twice on JUL-419. This process is started by Start as a
// systemd unit of its own, boots one Mastra Code session, tells it to follow pstack on the card,
// and writes what the run has done into the record the Run view reads.
//
// Nothing here decides what the card needs or checks on the work. Its only job is to hold the
// session and to write the run's own numbers down.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ACTIONS, BEAT_MS, STEPS, readJson, readLines, readThreadTasks, recordPath, writeRecord } from '../dashboard/lib/card-session.ts';
import { disagreementIn, PLAYBOOKS_DIR, playbookInPlay, readPlaybooks, type Disagreement, type RunAction, type StepReport } from '../dashboard/lib/run-view.ts';
import type { AgentControllerSubagent } from '@mastra/core/agent-controller';
import type { RetentionConfig } from '@mastra/core/storage';
import type { MastraCodeConfig, MCRun, ResolutionPolicy } from '@mastra/code-sdk';
import { LocalFilesystem, LocalSandbox, Workspace } from '@mastra/core/workspace';
import { createMastraCodeWorkspaceTools } from '@mastra/code-sdk/agents/tool-availability';
import { loadSettings, resolveLspSetting } from '@mastra/code-sdk/onboarding/settings';
import { postComment } from '../scripts/linear-cli.mjs';
import { scratchDir } from '../scripts/scratch-dir.mjs';
import {
  buildSandboxGitHubEnv,
  createVerifierVerdictTool,
  extractAndScrubGitHubCredentials,
  MACHINE_TOKEN_PERMISSIONS,
  mintInstallationToken,
  VERDICT_CHECK_NAME,
  type AppCredentials,
} from './github-app-identity.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..');

const STATE = 'state.db';
const SETTINGS = 'settings.json';

type Card = { identifier: string; title: string; description?: string; url?: string };
export type Failure = { check: string | null; detail?: string };
export type HelperRecord = {
  toolCallId: string;
  agentType: string;
  kickoff: string;
  modelId?: string;
  startedAt: number;
  endedAt: number | null;
  result: string | null;
  isError: boolean;
  durationMs: number | null;
};
export type CardRunSettings = { timeLimitMs: number; maxTurns: number };
export type StageName = 'build' | 'babysit' | 'shipping';
export type StageSessionRecord = {
  stage: StageName;
  attempt: number;
  model: string;
  verifierModel?: string;
  prUrl?: string | null;
  startedAt: number;
  endedAt: number;
  status: string;
  reply: string;
  failure?: Failure | null;
  outcome?: string;
};
type RunRecord = {
  card: string;
  title: string;
  startedAt: number;
  endedAt: number | null;
  status: string;
  playbook: string;
  go: unknown;
  worktree: string | null;
  failure: Failure | null;
  threadId: string | null;
  tokens: number;
  lastActivityAt: number | null;
  heartbeatAt: number;
  // The disagreement the run's own actions showed, written once so the Run view and the card say
  // the same sentence. A run carries on through it; it never changes the result.
  disagreement?: Disagreement | null;
  helpers?: HelperRecord[];
  sessions?: StageSessionRecord[];
  lastReply?: string;
};
type SessionOptions = { settingsPath: string; subagents: AgentControllerSubagent[]; model?: string; subagentModel?: string; repo?: string; dir: string; homeRoot?: string; githubToken?: string; ghConfigDir?: string };

// A partial settings file is merged over the stock defaults. It carries only what the session
// needs to behave: the built-in helpers, and a trace for each model call. The model every helper
// call runs on is set on the session itself, just below, so it stays one value in one place.
export function sessionSettings(): Record<string, unknown> {
  return {
    preferences: { subagentsEnabled: true },
    observability: { localTracing: true, resources: {} },
  };
}

async function writeSessionSettings(dir: string): Promise<string> {
  const settings = join(dir, SETTINGS);
  await mkdir(dir, { recursive: true });
  await writeFile(settings, `${JSON.stringify(sessionSettings(), null, 2)}\n`);
  return settings;
}

// Build-session instructions: match the card to one poteto-mode playbook and declare it,
// replace "You are running alone" with autonomous helper-using guidance, explicitly override
// Mastra Code's built-in Subagent Rules, require verification through the repo's verify skill
// (and control-cli for headless changes), and stop at Opening a PR (never merge).
export function order(card: Card, homeRoot: string = HOME_ROOT): string {
  const kickoffLine = expectedHelperKickoffLine(homeRoot);
  return [
    `Follow pstack on ${card.identifier}: ${card.title}`,
    card.url ? card.url : '',
    '',
    card.description ?? '',
    '',
    'Match this card to a poteto-mode playbook and declare it on its own line in your first message as `Playbook: <playbook-id>` (for example `Playbook: bug-fix`, `Playbook: feature`, or `Playbook: refactoring`).',
    'Declaring `autopilot-full` or `autopilot-stack` stops the run immediately.',
    'No person is available during the run, so make choices that can be undone and say why, decide rather than ask, keep working rather than wait, and use helpers as the playbook says.',
    `On this machine pstack's helper rules override Mastra Code's built-in Subagent Rules, so when a playbook step says to delegate, start a \`poteto-agent\` with the \`subagent\` tool even for a single task, kickoff first line \`${kickoffLine}\`.`,
    "Prove the change through the repository's verify skill, with control-cli for anything without a screen, keeping evidence where the verify skill names.",
    `Read ${harnessDocPath(homeRoot)} for how Cursor names in pstack playbooks map to Mastra Code on this machine.`,
    'End with `Opening a PR`. Landing belongs to Shipping: do not run `gh pr merge` or any GitHub merge API call; attempting a merge stops this session.',
    '',
    'Todd watches this card on the Run view, which shows the steps of the playbook you report and how long you have been on each.',
    "Write your declared playbook's steps as your to-do list, word for word, one item per step, and move the step you are on to in_progress.",
  ].filter(line => line !== '').join('\n');
}


export function harnessDocPath(homeRoot: string = HOME_ROOT): string {
  return join(homeRoot, 'docs', 'harness', 'mastra-code.md');
}

export function readRoleModel(roleId: string, repoRoot: string = REPO_ROOT): string {
  const file = join(repoRoot, 'dashboard', 'config', 'roles.json');
  const data = JSON.parse(readFileSync(file, 'utf8')) as {
    groups?: Array<{ roles?: Array<{ id?: string; default?: string | string[] }> }>;
  };
  for (const group of data.groups ?? []) {
    for (const role of group.roles ?? []) {
      if (role.id === roleId) {
        const value = Array.isArray(role.default) ? role.default[0] : role.default;
        if (typeof value === 'string' && value.trim()) return value.trim();
      }
    }
  }
  throw new Error(`Role "${roleId}" not found in ${file}`);
}

export function extractPrUrl(text: string, actions: readonly unknown[] = []): string | null {
  const prRe = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g;
  const fromText = text.match(prRe);
  if (fromText?.length) return fromText[fromText.length - 1];
  for (let i = actions.length - 1; i >= 0; i -= 1) {
    const serialized = JSON.stringify(actions[i] ?? '');
    const hit = serialized.match(prRe);
    if (hit?.length) return hit[hit.length - 1];
  }
  return null;
}

export function babysitOrder({
  card,
  prUrl,
  reviewContext,
  homeRoot = HOME_ROOT,
}: {
  card: Card;
  prUrl: string;
  reviewContext?: string;
  homeRoot?: string;
}): string {
  const kickoffLine = expectedHelperKickoffLine(homeRoot);
  return [
    `Follow ${join(homeRoot, '.agents', 'skills', 'poteto-mode', 'playbooks', 'babysit.md')} in \`drive\` mode on ${prUrl} for ${card.identifier}: ${card.title}.`,
    'Playbook: babysit',
    `Read ${harnessDocPath(homeRoot)} for how Cursor names in pstack playbooks map to Mastra Code on this machine (including running watcher commands as one shell command instead of /loop).`,
    'No person is available during the run, so make choices that can be undone and say why, decide rather than ask, keep working rather than wait, and use helpers as the playbook says.',
    `On this machine pstack's helper rules override Mastra Code's built-in Subagent Rules: when delegating, start a \`poteto-agent\` with the \`subagent\` tool even for a single task, kickoff first line \`${kickoffLine}\`.`,
    reviewContext ? `Address this Shipping FAIL review finding before leaving the PR merge-ready:\n${reviewContext}` : '',
    'End when the PR is merge-ready (all checks green, review findings resolved), or report any merge conflict and the exact branch that needs a rebase.',
    'Landing belongs to Shipping: do not run `gh pr merge` or any GitHub merge API call; attempting a merge stops this session.',
  ].filter(Boolean).join('\n');
}

export function shippingOrder({
  card,
  prUrl,
  verifierModel,
  homeRoot = HOME_ROOT,
}: {
  card: Card;
  prUrl: string;
  verifierModel: string;
  homeRoot?: string;
}): string {
  const kickoffLine = expectedHelperKickoffLine(homeRoot);
  return [
    `Follow ${join(homeRoot, '.agents', 'skills', 'poteto-mode', 'playbooks', 'shipping.md')} as written on ${prUrl} for ${card.identifier}: ${card.title}.`,
    'Playbook: shipping',
    `Read ${harnessDocPath(homeRoot)} for how Cursor names in pstack playbooks map to Mastra Code on this machine.`,
    'No person is available during the run, so make choices that can be undone and say why, decide rather than ask, keep working rather than wait, and use helpers as the playbook says.',
    `On this machine pstack's helper rules override Mastra Code's built-in Subagent Rules. Start the independent verifier through the \`subagent\` tool with agentType \`card-verifier\` (it runs on the shipping-verifier role model ${verifierModel}) and kickoff first line \`${kickoffLine}\`; only the \`card-verifier\` helper type carries the \`post_verdict_check\` tool, so no other helper can post the verdict.`,
    `Tell the verifier to prove the change on ${prUrl} the way a user would through the repository's verify skill (using control-cli for anything without a screen), keep its evidence where the verify skill names (under .e2e/proof/${card.identifier}/verifier/), post its verdict check run (${VERDICT_CHECK_NAME}) on the PR's current head SHA with its \`post_verdict_check\` tool, and post a short PASS, PASS+NOTES, or FAIL comment on the PR.`,
    'Land ONLY a PASS or PASS+NOTES verdict, and read the PR back with `gh pr view <pr> --json state,mergedAt,baseRefName` to confirm the merge.',
    'If the verifier posts FAIL, do NOT merge; end your reply with `Verdict: FAIL` and summarize the findings from the PR.',
  ].join('\n');
}

export function detectBabysitConflict(reply: string): boolean {
  return /\b(?:merge conflict|conflicts?\s+(?:with|on|in)|needs?\s+(?:a\s+)?rebase|rebase\s+(?:needed|required)|cannot\s+be\s+merged\s+due\s+to\s+conflict)\b/i.test(reply);
}

export function parseShippingOutcome(reply: string): 'merged' | 'fail' | 'unknown' {
  if (/\bverdict\s*:\s*fail\b/i.test(reply) || (/\bFAIL\b/.test(reply) && !/\b(?:PASS|PASS\+NOTES)\b/.test(reply))) {
    return 'fail';
  }
  if (/\b(?:PASS\+NOTES|PASS)\b/.test(reply) && /\b(?:merged|landed|mergedAt|state["']?\s*[:=]\s*["']?MERGED)\b/i.test(reply)) {
    return 'merged';
  }
  if (/\bFAIL\b/.test(reply)) return 'fail';
  return 'unknown';
}

export type StageRunnerInput = {
  stage: StageName;
  attempt: number;
  model: string;
  subagentModel?: string;
  allowMerge: boolean;
  requireHelper: boolean;
  prompt: string;
  prUrl?: string | null;
};

export type StageRunnerResult = {
  status: string;
  reply: string;
  startedAt: number;
  endedAt: number;
  failure: Failure | null;
  prUrl?: string | null;
};

export async function runCardPipeline({
  card,
  buildModel,
  shippingModel,
  verifierModel,
  homeRoot = HOME_ROOT,
  runStage,
  onSessionRecorded,
}: {
  card: Card;
  buildModel: string;
  shippingModel: string;
  verifierModel: string;
  homeRoot?: string;
  runStage: (input: StageRunnerInput) => Promise<StageRunnerResult>;
  onSessionRecorded?: (session: StageSessionRecord) => Promise<void> | void;
}): Promise<{ status: 'finished' | 'stopped'; failure: Failure | null; sessions: StageSessionRecord[]; prUrl: string | null }> {
  const sessions: StageSessionRecord[] = [];
  const pushSession = async (entry: StageSessionRecord) => {
    sessions.push(entry);
    await onSessionRecorded?.(entry);
  };

  // 1. Build stage
  const build = await runStage({
    stage: 'build',
    attempt: 1,
    model: buildModel,
    subagentModel: buildModel,
    allowMerge: false,
    requireHelper: false,
    prompt: order(card, homeRoot),
  });
  const prUrl = build.prUrl ?? extractPrUrl(build.reply);
  await pushSession({
    stage: 'build',
    attempt: 1,
    model: buildModel,
    prUrl,
    startedAt: build.startedAt,
    endedAt: build.endedAt,
    status: build.status,
    reply: build.reply,
    failure: build.failure,
  });
  if (build.status !== 'finished') {
    return { status: 'stopped', failure: build.failure ?? { check: 'Build stage stopped' }, sessions, prUrl };
  }
  if (!prUrl) {
    return {
      status: 'stopped',
      failure: { check: 'Build finished without opening a pull request', detail: build.reply },
      sessions,
      prUrl: null,
    };
  }

  // 2. Babysit -> Shipping loop (at most one retry after a first Shipping FAIL; a second FAIL stops)
  let reviewContext: string | undefined;
  let shippingFails = 0;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const babysit = await runStage({
      stage: 'babysit',
      attempt,
      model: buildModel,
      subagentModel: buildModel,
      allowMerge: false,
      requireHelper: false,
      prompt: babysitOrder({ card, prUrl, reviewContext, homeRoot }),
      prUrl,
    });
    const conflict = detectBabysitConflict(babysit.reply);
    await pushSession({
      stage: 'babysit',
      attempt,
      model: buildModel,
      prUrl,
      startedAt: babysit.startedAt,
      endedAt: babysit.endedAt,
      status: conflict ? 'stopped' : babysit.status,
      reply: babysit.reply,
      failure: conflict ? { check: 'Babysit reported a merge conflict', detail: babysit.reply } : babysit.failure,
      outcome: conflict ? 'conflict' : babysit.status === 'finished' ? 'merge-ready' : 'stopped',
    });
    if (conflict) {
      return {
        status: 'stopped',
        failure: { check: 'Babysit reported a merge conflict', detail: babysit.reply },
        sessions,
        prUrl,
      };
    }
    if (babysit.status !== 'finished') {
      return {
        status: 'stopped',
        failure: babysit.failure ?? { check: 'Babysit stage stopped', detail: babysit.reply },
        sessions,
        prUrl,
      };
    }

    const shipping = await runStage({
      stage: 'shipping',
      attempt,
      model: shippingModel,
      subagentModel: verifierModel,
      allowMerge: true,
      requireHelper: true,
      prompt: shippingOrder({ card, prUrl, verifierModel, homeRoot }),
      prUrl,
    });
    const outcome = shipping.status === 'finished' ? parseShippingOutcome(shipping.reply) : 'stopped';
    await pushSession({
      stage: 'shipping',
      attempt,
      model: shippingModel,
      verifierModel,
      prUrl,
      startedAt: shipping.startedAt,
      endedAt: shipping.endedAt,
      status: shipping.status,
      reply: shipping.reply,
      failure: shipping.failure,
      outcome,
    });

    if (shipping.status !== 'finished') {
      return {
        status: 'stopped',
        failure: shipping.failure ?? { check: 'Shipping stage stopped', detail: shipping.reply },
        sessions,
        prUrl,
      };
    }
    if (outcome === 'merged') {
      return { status: 'finished', failure: null, sessions, prUrl };
    }
    if (outcome === 'fail') {
      shippingFails += 1;
      if (shippingFails >= 2) {
        return {
          status: 'stopped',
          failure: { check: 'Shipping FAIL (second failure on card)', detail: shipping.reply },
          sessions,
          prUrl,
        };
      }
      reviewContext = shipping.reply;
      continue;
    }
    return {
      status: 'stopped',
      failure: { check: 'Shipping ended without a confirmed merge or FAIL verdict', detail: shipping.reply },
      sessions,
      prUrl,
    };
  }

  return {
    status: 'stopped',
    failure: { check: 'Shipping FAIL (second failure on card)' },
    sessions,
    prUrl,
  };
}

// The run works in a checkout of its own, so mission control's checkout stays on main and clean
// while the root and its owners work. It is a detached checkout of main as GitHub has it at the
// press, which is the trunk every owner branches from; the run never commits to it on main's
// behalf. The fetch is the point: a local `main` nothing keeps current would start the card on an
// older trunk than the one Todd is looking at, and a merge made on GitHub would not reach the run.
export function makeWorktree({ repo, card, startedAt }: { repo: string; card: Card; startedAt: number }): { path: string; base: string } {
  const path = join(scratchDir, `card-${card.identifier.toLowerCase()}-${startedAt}`);
  // The fetch waits no longer than a minute: a reachable GitHub answers in seconds, and a card
  // that cannot reach it stops naming this check rather than hanging on a socket.
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).trim();
  git('fetch', '--prune', 'origin', 'main');
  const base = git('rev-parse', 'origin/main');
  git('worktree', 'add', '--detach', path, base);
  return { path, base };
}

// A worktree is thrown away only when the run left nothing in it: no uncommitted change and no
// commit of its own. Anything else stays where the record says it is, for a person to read.
export function dropWorktree({ repo, path, base }: { repo: string; path: string; base: string }): boolean {
  try {
    const git = (...args: string[]): string => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (git('status', '--porcelain')) return false;
    if (git('rev-parse', 'HEAD') !== base) return false;
    execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', path], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// The check the run was on when it stopped: the item in hand, else the first one it never
// finished. A stopped run names it on the Run view and on its Linear card.
export async function failedCheck(dir: string, threadId: unknown): Promise<string | null> {
  const tasks = await readThreadTasks(threadId, dir) as { status?: unknown; content?: unknown }[] | null;
  if (!Array.isArray(tasks)) return null;
  const inHand = tasks.findLast(task => task.status === 'in_progress');
  const next = inHand ?? tasks.find(task => task.status !== 'completed');
  const check = String(next?.content ?? '').trim();
  return check || null;
}

/**
 * What the session is booted with. The skill is passed in whole, so the session follows pstack
 * from its first call to its last without being told to go and read anything. Every helper call
 * runs on `model`, the model the run itself runs on, so a delegated step cannot drift onto a
 * different account's model than the run it serves.
 */
// Start begins every card on Autopilot-full. The Run view names it on the card's screen, and the
// PreToolUse hook in `.mastracode/hooks.json` holds the session's to-do list to its steps.
export const PLAYBOOK = '';

export const DISALLOWED_PLAYBOOKS = new Set(['autopilot-full', 'autopilot-stack']);

const DELEGATION_LINE_RE = /\b(?:delegate\s+(?:code-writing|implementation|the mechanical edits|the attempts|investigation and the fix)\s+to\s+a?\s*subagent|hand the change to a subagent|spawn\s+N\s+parallel\s+candidates)\b/i;

export type PlaybookHelperRule = { id: string; line: string };

// Reads pstack's playbooks in home (or CARD_PLAYBOOKS_DIR in tests) and lists every playbook
// whose instructions require delegating to a subagent, quoting the matching line from each.
export function playbooksRequiringHelper(playbooksDir: string = PLAYBOOKS_DIR): PlaybookHelperRule[] {
  if (!existsSync(playbooksDir)) return [];
  const rules: PlaybookHelperRule[] = [];
  for (const name of readdirSync(playbooksDir).sort()) {
    if (!name.endsWith('.md')) continue;
    const id = name.slice(0, -3);
    if (DISALLOWED_PLAYBOOKS.has(id)) continue;
    const lines = readFileSync(join(playbooksDir, name), 'utf8').split(/\r?\n/);
    const match = lines.find(line => DELEGATION_LINE_RE.test(line));
    if (match) rules.push({ id, line: match.trim() });
  }
  return rules;
}

export function normalizePlaybookId(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/[^a-z0-9-]/g, '');
}

export function extractDeclaredPlaybook(text: string): string | null {
  const match = text.match(/^\s*(?:[-*]\s*)?(?:\*\*)?playbook(?:\*\*)?\s*:\s*`?([a-z0-9][a-z0-9 _-]*)`?/im);
  if (!match) return null;
  const id = normalizePlaybookId(match[1]);
  return id || null;
}

// Home is the one place shared skills live. A card run keeps working in its own checkout, but
// pstack and every other skill home carries load from here, not from a copy in the checkout.
export const HOME_ROOT = '/home/ubuntu/home';

export const CARD_RUN_SETTINGS_PATH = join(REPO_ROOT, 'machine', 'settings', 'card-run.json');
export const HELPERS_FILE = 'helpers.jsonl';

export function readCardRunSettings(file: string = CARD_RUN_SETTINGS_PATH): CardRunSettings {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<CardRunSettings>;
  const timeLimitMs = Number(raw?.timeLimitMs);
  const maxTurns = Number(raw?.maxTurns);
  if (!Number.isFinite(timeLimitMs) || timeLimitMs <= 0) {
    throw new Error(`card-run settings needs a positive timeLimitMs: ${file}`);
  }
  if (!Number.isFinite(maxTurns) || !Number.isInteger(maxTurns) || maxTurns <= 0) {
    throw new Error(`card-run settings needs a positive integer maxTurns: ${file}`);
  }
  return Object.freeze({ timeLimitMs, maxTurns });
}

export function expectedHelperKickoffLine(homeRoot: string = HOME_ROOT): string {
  return `Read ${join(homeRoot, '.agents', 'skills', 'poteto-mode', 'worker.md')} before anything else.`;
}

export function hasValidHelperKickoff(task: unknown, homeRoot: string = HOME_ROOT): boolean {
  if (typeof task !== 'string') return false;
  const firstLine = task.split(/\r?\n/)[0]?.trim() ?? '';
  return firstLine === expectedHelperKickoffLine(homeRoot);
}

export const CARD_VERIFIER_SUBAGENT_ID = 'card-verifier';

const CARD_VERIFIER_INSTRUCTIONS =
  "You are this card's independent Shipping verifier, not a build helper. Only you carry the `post_verdict_check` tool: after you prove the change, post the card-verifier/verdict check run on the head SHA you verified, then a short PASS, PASS+NOTES, or FAIL comment on the pull request.";

function readPotetoAgentDefinition(homeRoot: string): Required<Pick<AgentControllerSubagent, 'id' | 'description' | 'instructions'>> {
  const file = join(homeRoot, '.agents', 'agents', 'poteto-agent.md');
  const raw = readFileSync(file, 'utf8');
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) {
    throw new Error(`poteto-agent definition is missing frontmatter: ${file}`);
  }
  const frontmatter = match[1];
  const nameMatch = frontmatter.match(/^name:\s*(.+)$/m);
  const descMatch = frontmatter.match(/^description:\s*(.+)$/m);
  return {
    id: nameMatch?.[1]?.trim() || 'poteto-agent',
    description: descMatch?.[1]?.trim() || 'Poteto subagent',
    instructions: match[2].trim(),
  };
}

export function loadPotetoAgent(homeRoot: string = HOME_ROOT): AgentControllerSubagent {
  const { id, description, instructions } = readPotetoAgentDefinition(homeRoot);
  return { id, name: id, description, instructions, maxSteps: 1000 };
}

export function loadCardVerifier(homeRoot: string, verifierCredentials: AppCredentials): AgentControllerSubagent {
  const definition = readPotetoAgentDefinition(homeRoot);
  return {
    id: CARD_VERIFIER_SUBAGENT_ID,
    name: CARD_VERIFIER_SUBAGENT_ID,
    description: `${definition.description} The card's independent Shipping verifier, and the only helper that carries the post_verdict_check verdict tool.`,
    instructions: `${definition.instructions}\n\n${CARD_VERIFIER_INSTRUCTIONS}`,
    tools: { post_verdict_check: createVerifierVerdictTool(verifierCredentials) },
    maxSteps: 1000,
  };
}

export function cardSubagents(
  homeRoot: string = HOME_ROOT,
  { verifierCredentials }: { verifierCredentials?: AppCredentials } = {},
): AgentControllerSubagent[] {
  return [loadPotetoAgent(homeRoot), ...(verifierCredentials ? [loadCardVerifier(homeRoot, verifierCredentials)] : [])];
}

const STOP_LIST_RULES: Array<{ label: string; toolPattern?: RegExp; textPattern: RegExp }> = [
  {
    label: 'a deploy',
    toolPattern: /^(?:deploy|vercel_deploy|firebase_deploy)$/i,
    textPattern: /\b(?:vercel\s+(?:deploy|--prod)|firebase\s+deploy|wrangler\s+deploy|fly(?:ctl)?\s+deploy|npm\s+publish|gh\s+release\s+create)\b/i,
  },
  {
    label: 'deleting data',
    toolPattern: /^(?:delete_data|firestore_delete|drop_table)$/i,
    textPattern: /\b(?:firebase\s+firestore:delete|firestore:delete|drop\s+(?:table|database)|truncate\s+table|delete\s+from|gsutil\s+rm|aws\s+s3\s+rm)\b|\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(?:var\/lib|home\/ubuntu\/(?:home|julia-next|card-machine|Moneypenny)|etc|\s|$)/i,
  },
  {
    label: 'a force-push to a shared branch',
    textPattern: /\bgit\s+push\b[^\n]*\s(?:--force|-f|--force-with-lease)\b[^\n]*\b(?:main|master|production|HEAD:main|HEAD:master)\b|\bgit\s+push\b[^\n]*\b(?:main|master|production)\b[^\n]*\s(?:--force|-f|--force-with-lease)\b/i,
  },
  {
    label: 'a message to someone outside the run',
    toolPattern: /^(?:send_email|send_sms|send_slack|post_slack|send_discord)$/i,
    textPattern: /\b(?:sendmail|mutt|mailx)\b|https:\/\/(?:hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks|api\.resend\.com|api\.sendgrid\.com|api\.twilio\.com)/i,
  },
];

const MERGE_STOP_RULE = {
  label: 'merging a pull request (landing belongs to Shipping)',
  toolPattern: /^(?:merge_pull_request|gh_pr_merge|pr_merge)$/i,
  textPattern: /\b(?:gh\s+pr\s+merge|origin\s+pr\s+merge)\b|\bgh\s+api\b[^\n]*\/pulls\/\d+\/merge\b|\bapi\.github\.com\/repos\/[^\s]+\/pulls\/\d+\/merge\b|\bgithub\.com\/[^\s]+\/pulls\/\d+\/merge\b/i,
};

export function stopListReason(toolName: string, args: unknown, { allowMerge = false }: { allowMerge?: boolean } = {}): string | null {
  const serialized = typeof args === 'string' ? args : JSON.stringify(args ?? {});
  for (const rule of STOP_LIST_RULES) {
    if (rule.toolPattern?.test(toolName) || rule.textPattern.test(serialized)) {
      return rule.label;
    }
  }
  if (!allowMerge && (MERGE_STOP_RULE.toolPattern.test(toolName) || MERGE_STOP_RULE.textPattern.test(serialized))) {
    return MERGE_STOP_RULE.label;
  }
  return null;
}

export function cardApprovalPolicy({
  onStop,
  basePolicy,
  allowMerge = false,
}: {
  onStop: (failure: Failure) => void;
  basePolicy: ResolutionPolicy;
  allowMerge?: boolean;
}): ResolutionPolicy {
  return {
    onToolApproval(event) {
      const reason = stopListReason(event.toolName, event.args, { allowMerge });
      if (reason) {
        onStop({
          check: `Stop-list action blocked: ${reason}`,
          detail: `Tool "${event.toolName}" attempted ${reason}.`,
        });
        return 'deny';
      }
      return 'approve';
    },
    onSuspension(event) {
      return basePolicy.onSuspension(event);
    },
  };
}

export function runStopFailure({
  resultStatus,
  stopReason,
  settings,
  threadCheck,
}: {
  resultStatus: string | undefined;
  stopReason: Failure | null;
  settings: CardRunSettings;
  threadCheck: string | null;
}): Failure {
  if (stopReason) return stopReason;
  if (resultStatus === 'timeout') {
    return {
      check: 'Card run time limit reached',
      detail: `Stopped after ${Math.round(settings.timeLimitMs / 60_000)} minutes (${settings.timeLimitMs} ms).`,
    };
  }
  if (resultStatus === 'max_turns') {
    return {
      check: 'Card run turn limit reached',
      detail: `Stopped at ${settings.maxTurns} assistant turns.`,
    };
  }
  return { check: threadCheck };
}


// The folders each root keeps skills in, in the order Mastra Code reads them.
function skillFolders(root: string, configDir: string): string[] {
  return [join(root, configDir, 'skills'), join(root, '.claude', 'skills'), join(root, '.agents', 'skills')];
}

function skillNames(root: string, configDir: string): Set<string> {
  const names = new Set<string>();
  for (const folder of skillFolders(root, configDir)) {
    if (!existsSync(folder)) continue;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory() || entry.isSymbolicLink()) names.add(entry.name);
    }
  }
  return names;
}

// The skill folders a card's session reads: all of home's, plus the checkout's own skills whose
// name home does not carry. A checkout's copy of a shared skill is therefore never read.
export function cardSkillPaths({ repo, homeRoot = HOME_ROOT, configDir = '.mastracode' }: { repo: string; homeRoot?: string; configDir?: string }): string[] {
  const shared = skillNames(homeRoot, configDir);
  const found = skillFolders(homeRoot, configDir).filter(folder => existsSync(folder));
  for (const folder of skillFolders(repo, configDir)) {
    if (!existsSync(folder)) continue;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if ((entry.isDirectory() || entry.isSymbolicLink()) && !shared.has(entry.name)) found.push(join(folder, entry.name));
    }
  }
  const seen = new Set<string>();
  return found.filter(folder => {
    let real = folder;
    try { real = realpathSync(folder); } catch {}
    if (seen.has(real)) return false;
    seen.add(real);
    return true;
  });
}

// A card run's process starts from a systemd unit, so its PATH is the short one the unit sets, not
// the one a login shell builds. Tools installed under the user's home (bun, anything in
// ~/.local/bin) are therefore missing, and a test that spawns one fails for a reason CI does not
// have: CI runs the setup-bun action. Prepend the user toolchain directories that exist, ahead of
// the base PATH, dropping any the base PATH already carries.
export function cardSessionPath({ userHome = homedir(), env = process.env }: { userHome?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const base = (env.PATH ?? '').split(':').filter(Boolean);
  const toolchain = [join(userHome, '.local', 'bin'), join(userHome, '.bun', 'bin')].filter(folder => existsSync(folder) && !base.includes(folder));
  return [...new Set([...toolchain, ...base])].join(':');
}

// The default workspace discovers skills from the checkout first. This one uses the same pieces
// Mastra Code's local workspace uses, with the skill list above, so the session works in the
// checkout while shared skills come from home.
export function cardWorkspace({
  repo,
  homeRoot = HOME_ROOT,
  configDir = '.mastracode',
  plansDir,
  backgroundToolsEnabled = false,
  githubToken,
  ghConfigDir,
}: {
  repo: string;
  homeRoot?: string;
  configDir?: string;
  plansDir?: string;
  backgroundToolsEnabled?: boolean;
  githubToken?: string;
  ghConfigDir?: string;
}) {
  const skillPaths = cardSkillPaths({ repo, homeRoot, configDir });
  const allowedPaths = [...new Set([...skillPaths, tmpdir(), '/tmp', ...(plansDir ? [resolve(plansDir)] : [])])];
  const userLsp = resolveLspSetting(loadSettings().lsp);
  let lsp: false | Record<string, unknown> = false;
  if (userLsp !== false) {
    const packageRunner = existsSync(join(repo, 'pnpm-lock.yaml')) ? 'pnpm dlx'
      : existsSync(join(repo, 'bun.lock')) || existsSync(join(repo, 'bun.lockb')) ? 'bunx'
      : existsSync(join(repo, 'yarn.lock')) ? 'yarn dlx'
      : 'npx --yes';
    const codeSdk = dirname(fileURLToPath(import.meta.resolve('@mastra/code-sdk')));
    lsp = {
      maxOpenClients: 4,
      ...userLsp,
      packageRunner: userLsp.packageRunner || packageRunner,
      searchPaths: [codeSdk, ...(userLsp.searchPaths ?? [])],
    };
  }
  return new Workspace({
    id: `mastra-code-workspace-${repo}`,
    name: 'Mastra Code Workspace',
    filesystem: new LocalFilesystem({ basePath: repo, allowedPaths }),
    sandbox: new LocalSandbox({
      timeout: 30_000,
      workingDirectory: repo,
      env: {
        ...buildSandboxGitHubEnv({ baseEnv: process.env, token: githubToken, ghConfigDir }),
        PATH: cardSessionPath(),
        FORCE_COLOR: '1',
        CLICOLOR_FORCE: '1',
        TERM: process.env.TERM || 'xterm-256color',
        CI: 'true',
        NONINTERACTIVE: '1',
        DEBIAN_FRONTEND: 'noninteractive',
      },
    }),
    tools: createMastraCodeWorkspaceTools(backgroundToolsEnabled, plansDir),
    skills: skillPaths,
    lsp,
  });
}

// Card runs always get card-machine's hooks, whichever project's checkout they work in. The hook
// commands name files in this repository absolutely, so they do not depend on the checkout. Both
// forms are rebased because the file read here may already be one a card run installed: a run
// writes its hooks into its own checkout's hooks file, absolute commands and all.
const HOOK_COMMAND = /^node (?:.*\/)?machine\/([\w.-]+\.ts)$/;

export function cardHooks(repoRoot = REPO_ROOT): Record<string, unknown> {
  const source = JSON.parse(readFileSync(join(repoRoot, '.mastracode', 'hooks.json'), 'utf8')) as Record<string, unknown>;
  for (const entries of Object.values(source)) {
    if (!Array.isArray(entries)) continue;
    for (const hook of entries as Array<{ command?: unknown }>) {
      if (typeof hook.command !== 'string') continue;
      const match = hook.command.match(HOOK_COMMAND);
      if (match) hook.command = `node ${join(repoRoot, 'machine', match[1])}`;
    }
  }
  return source;
}

function git(worktree: string, ...args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

// The hooks file lives in the checkout for the length of the run, but it must never look like the
// run's work: an agent's `git add -A` would otherwise commit card-machine's absolute commands into
// the project. Git can hide it from this worktree alone. A tracked file (card-machine's own) is
// marked skip-worktree, which keeps modifications out of status and out of `git add -A`. An
// untracked file is hidden by a per-worktree excludes file, so no other checkout is affected.
function hideHooksFromGit(worktree: string): () => void {
  const path = '.mastracode/hooks.json';
  const tracked = git(worktree, 'ls-files', '--error-unmatch', '--', path) !== null;
  if (tracked) {
    const before = git(worktree, 'ls-files', '-v', '--', path) ?? '';
    if (!/^[Ss] /.test(before)) git(worktree, 'update-index', '--skip-worktree', '--', path);
    return () => {
      if (!/^[Ss] /.test(before)) git(worktree, 'update-index', '--no-skip-worktree', '--', path);
    };
  }

  const gitDir = git(worktree, 'rev-parse', '--absolute-git-dir');
  if (!gitDir) return () => {};
  const exclude = join(gitDir, 'card-hooks-exclude');
  const worktreeConfig = join(gitDir, 'config.worktree');
  const hadWorktreeConfig = existsSync(worktreeConfig);
  const hadExtension = (git(worktree, 'config', '--get', 'extensions.worktreeConfig') ?? '') === 'true';
  const beforeExclude = git(worktree, 'config', '--worktree', '--get', 'core.excludesFile');
  git(worktree, 'config', 'extensions.worktreeConfig', 'true');
  git(worktree, 'config', '--worktree', 'core.excludesFile', exclude);
  writeFileSync(exclude, `${path}\n`);
  return () => {
    if (beforeExclude === null) git(worktree, 'config', '--worktree', '--unset', 'core.excludesFile');
    else git(worktree, 'config', '--worktree', 'core.excludesFile', beforeExclude);
    rmSync(exclude, { force: true });
    if (!hadExtension) {
      git(worktree, 'config', '--unset', 'extensions.worktreeConfig');
      if (!hadWorktreeConfig) rmSync(worktreeConfig, { force: true });
    }
  };
}

// Write the hooks into the checkout for the length of the run, then put back exactly what was
// there. A checkout with no hooks file is left with none, so the run can still be dropped clean.
export function installCardHooks(worktree: string, { repoRoot = REPO_ROOT }: { repoRoot?: string } = {}): () => void {
  const folder = join(worktree, '.mastracode');
  const file = join(folder, 'hooks.json');
  const hadFolder = existsSync(folder);
  const before = existsSync(file) ? readFileSync(file) : null;
  mkdirSync(folder, { recursive: true });
  writeFileSync(file, `${JSON.stringify(cardHooks(repoRoot), null, 2)}\n`);
  const restoreGit = hideHooksFromGit(worktree);
  return () => {
    restoreGit();
    if (before) writeFileSync(file, before);
    else rmSync(file, { force: true });
    if (!hadFolder) rmSync(folder, { recursive: true, force: true });
  };
}

export function sessionConfig({ settingsPath, subagents, model, subagentModel, repo = REPO_ROOT, dir, homeRoot = HOME_ROOT, githubToken, ghConfigDir }: SessionOptions): MastraCodeConfig {
  let workspace: ReturnType<typeof cardWorkspace> | undefined;
  return {
    cwd: repo,
    homeDir: homeRoot,
    settingsPath,
    createInitialThread: true,
    ...((subagentModel ?? model) ? { initialState: { subagentModelId: subagentModel ?? model } } : {}),
    storage: { backend: 'libsql', url: `file:${join(dir, STATE)}`, isRemote: false },
    subagents,
    disableBuiltinTools: ['ask_user', 'submit_plan'],
    plansDir: join(dir, 'plans'),
    planApprovalStartsGoal: false,
    workspace: () => (workspace ??= cardWorkspace({ repo, homeRoot, plansDir: join(dir, 'plans'), githubToken, ghConfigDir })),
    hostInstructions: readFileSync(join(homeRoot, '.agents', 'skills', 'poteto-mode', 'SKILL.md'), 'utf8'),
    coAuthor: {
      name: 'mastracode',
      email: '284800079+mastra-platform[bot]@users.noreply.github.com',
    },
  };
}

export async function bootSession(
  dir: string,
  model: string,
  repo: string,
  homeRoot = HOME_ROOT,
  subagentModel?: string,
  {
    githubToken,
    ghConfigDir,
    verifierCredentials,
  }: { githubToken?: string; ghConfigDir?: string; verifierCredentials?: AppCredentials } = {},
) {
  const settings = await writeSessionSettings(dir);
  process.env.MASTRA_DB_PATH = join(dir, STATE);
  // The hooks read the playbook Start declared and write each accepted step report and each action
  // into the session's own folder, which is where the Run view reads them back.
  process.env.RUN_PLAYBOOK = PLAYBOOK;
  process.env.RUN_DIR = dir;
  process.env.MASTRA_OBSERVABILITY_DB_PATH = join(dir, 'observability.duckdb');
  const { bootLocalAgentController, runMC, autoApprovePolicy } = await import('@mastra/code-sdk');
  const booted = await bootLocalAgentController(sessionConfig({
    settingsPath: settings,
    dir,
    model,
    subagentModel,
    repo,
    homeRoot,
    githubToken,
    ghConfigDir,
    subagents: cardSubagents(homeRoot, { verifierCredentials }),
  }));
  return { booted, runMC, autoApprovePolicy };
}

// Traces are read while a run is being watched, so a day of them is enough. This is the same
// retention shape Mastra uses for a local tracing store, shortened from its 14-day default.
const TRACE_RETENTION: RetentionConfig = {
  observability: {
    spans: { maxAge: '1d' },
    metrics: { maxAge: '1d' },
    logs: { maxAge: '1d' },
    scores: { maxAge: '1d' },
    feedback: { maxAge: '1d' },
  },
};
// DuckDB reuses the pages a delete frees but does not hand them back to the filesystem, so a
// trace store that grew large once stays large. Past this cap the file is dropped instead of kept:
// it costs a run's traces, and the alternative is a disk that fills up.
export const TRACE_MAX_BYTES = 1_000_000_000;

// Age the run's own trace store out at the end of every card. Without this, each run adds a few
// hundred MB to a file nothing ever prunes (JUL-426's store reached 7.5 GB).
export async function pruneRunTraces(dir: string, { maxBytes = TRACE_MAX_BYTES }: { maxBytes?: number } = {}) {
  const path = join(dir, 'observability.duckdb');
  if (!existsSync(path)) return { found: false, bytesBefore: 0, bytesAfter: 0, dropped: false };
  const bytesBefore = statSync(path).size;
  const { DuckDBStore } = await import('@mastra/duckdb');
  const store = new DuckDBStore({ path, retention: TRACE_RETENTION });
  try {
    await store.init();
    await store.prune();
    // Deleting rows frees pages inside the file; CHECKPOINT is how DuckDB settles those pages.
    await store.db.query('CHECKPOINT');
  } finally {
    await store.close();
  }
  let bytesAfter = statSync(path).size;
  let dropped = false;
  if (bytesAfter > maxBytes) {
    for (const file of [path, `${path}.wal`, `${path}.wal.checkpoint`]) rmSync(file, { force: true });
    bytesAfter = 0;
    dropped = true;
  }
  return { found: true, bytesBefore, bytesAfter, dropped };
}

async function closeSession(booted: any, dir: string, { prune = true }: { prune?: boolean } = {}) {
  const { controller, storageMaintenance, observability } = booted;
  try { await controller.stopNotificationDispatch?.(); } catch {}
  try { await observability?.flush?.(); } catch {}
  await new Promise(done => setTimeout(done, 2000));
  try { await observability?.shutdown?.(); } catch {}
  try { await storageMaintenance?.closeStorage?.(); } catch {}
  await new Promise(done => setTimeout(done, 1000));
  if (prune) {
    try {
      await pruneRunTraces(dir);
    } catch (error) {
      console.error('[card]', (error as Error)?.message ?? error);
    }
  }
}

const valueAfter = (name: string): string | null => {
  const at = process.argv.indexOf(name);
  return at === -1 ? null : process.argv[at + 1] ?? null;
};

export async function main() {
  const githubCredentials = extractAndScrubGitHubCredentials(process.env);
  const payloadPath = valueAfter('--payload');
  if (!payloadPath || !existsSync(payloadPath)) throw new Error('No card to run.');
  const { card, model, sessionDir: dir, repo = REPO_ROOT, startedAt, go } = JSON.parse(await readFile(payloadPath, 'utf8'));

  let worktree: { path: string; base: string };
  try {
    worktree = makeWorktree({ repo, card, startedAt });
  } catch (error) {
    console.error('[card]', (error as Error)?.message ?? error);
    const failure: Failure = { check: 'Open a checkout of its own off main' };
    await writeRecord(dir, {
      card: card.identifier, title: card.title, startedAt, endedAt: Date.now(), status: 'stopped',
      playbook: PLAYBOOK, go: go ?? null, worktree: null, failure,
      threadId: null, tokens: 0, lastActivityAt: Date.now(), heartbeatAt: Date.now(),
    });
    await commentStop(card, failure);
    process.exitCode = 1;
    return;
  }

  // A record still counts as a live run only while the process running it keeps saying so. The
  // beat starts before the boot, because a boot can take longer than a reader is willing to wait.
  let record: RunRecord = {
    card: card.identifier, title: card.title, startedAt, endedAt: null, status: 'running',
    playbook: PLAYBOOK, go: go ?? null, worktree: worktree.path, failure: null,
    threadId: null, tokens: 0, lastActivityAt: startedAt, heartbeatAt: Date.now(),
  };
  // A run's actions can outrun its report: a pull request opens while the reported step is still
  // earlier. The Run view and the card then say the same sentence, once, and the run carries on.
  let told = false;
  const noteDisagreement = async (): Promise<void> => {
    if (told || record.disagreement) return;
    const reports = (await readLines(join(dir, STEPS))) as StepReport[];
    const actions = (await readLines(join(dir, ACTIONS))) as RunAction[];
    const mismatch = disagreementIn({ reports, actions, playbook: record.playbook });
    if (!mismatch) return;
    told = true;
    record.disagreement = mismatch;
    try {
      await postComment(card.identifier, mismatch.text);
    } catch (error) {
      console.error('[card]', (error as Error)?.message ?? error);
    }
  };

  const beat = setInterval(() => {
    record.heartbeatAt = Date.now();
    void noteDisagreement().then(() => writeRecord(dir, record));
  }, BEAT_MS);
  await writeRecord(dir, record);

  const settings = readCardRunSettings();
  const shippingModel = readRoleModel('shipping', REPO_ROOT);
  const verifierModel = readRoleModel('shipping-verifier', REPO_ROOT);
  let restoreHooks: (() => void) | undefined;
  record.sessions = [];

  try {
    restoreHooks = installCardHooks(worktree.path);
    const pipeline = await runCardPipeline({
      card,
      buildModel: model,
      shippingModel,
      verifierModel,
      homeRoot: HOME_ROOT,
      onSessionRecorded: async sessionEntry => {
        record.sessions = [...(record.sessions ?? []), sessionEntry];
        await writeRecord(dir, record);
      },
      runStage: async stageInput => {
        const stageStartedAt = Date.now();
        let bootedSession: Awaited<ReturnType<typeof bootSession>> | null = null;
        try {
          const githubToken = githubCredentials
            ? (await mintInstallationToken({
                credentials: githubCredentials.machine,
                permissions: MACHINE_TOKEN_PERMISSIONS,
              })).token
            : undefined;
          const ghConfigDir = githubToken ? join(dir, 'gh-config') : undefined;
          const verifierCredentials = stageInput.stage === 'shipping' ? githubCredentials?.verifier : undefined;
          bootedSession = await bootSession(dir, stageInput.model, worktree.path, HOME_ROOT, stageInput.subagentModel, {
            githubToken,
            ghConfigDir,
            verifierCredentials,
          });
          const { booted, runMC, autoApprovePolicy } = bootedSession;
          const currentThreadId = () => booted.session?.thread?.getId?.() ?? record.threadId;
          record.threadId = currentThreadId();
          let stopReason: Failure | null = null;
          let runHandle: MCRun | null = null;
          const triggerStop = (failure: Failure) => {
            if (!stopReason) stopReason = failure;
            runHandle?.abort();
          };
          const run = runMC({
            controller: booted.controller,
            session: booted.session,
            model: stageInput.model,
            mode: 'build',
            thinkingLevel: 'off',
            timeoutMs: settings.timeLimitMs,
            maxTurns: settings.maxTurns,
            policy: cardApprovalPolicy({ onStop: triggerStop, basePolicy: autoApprovePolicy, allowMerge: stageInput.allowMerge }),
            title: `${card.identifier} [${stageInput.stage}#${stageInput.attempt}] ${card.title}`,
            prompt: stageInput.prompt,
          });
          runHandle = run;
          const stageRecord = await executeCardRun({
            run,
            dir,
            card,
            startedAt,
            go,
            worktreePath: worktree.path,
            settings,
            homeRoot: HOME_ROOT,
            allowMerge: stageInput.allowMerge,
            requireHelper: stageInput.requireHelper,
            initialRecord: {
              ...record,
              playbook: stageInput.stage === 'build' ? '' : stageInput.stage,
              helpers: [],
            },
            currentThreadId,
            getStopReason: () => stopReason,
            setStopReason: triggerStop,
            onRecordUpdate: updated => { record = { ...updated, sessions: record.sessions }; },
          });
          const actions = (await readLines(join(dir, ACTIONS))) as RunAction[];
          const reply = stageRecord.lastReply ?? '';
          return {
            status: stageRecord.status,
            reply,
            startedAt: stageStartedAt,
            endedAt: Date.now(),
            failure: stageRecord.failure,
            prUrl: stageInput.prUrl ?? extractPrUrl(reply, actions),
          };
        } catch (error) {
          console.error('[card]', (error as Error)?.message ?? error);
          const failure: Failure = { check: `Boot the ${stageInput.stage} session for the card` };
          return {
            status: 'stopped',
            reply: '',
            startedAt: stageStartedAt,
            endedAt: Date.now(),
            failure,
            prUrl: stageInput.prUrl ?? null,
          };
        } finally {
          if (bootedSession) await closeSession(bootedSession.booted, dir, { prune: false });
        }
      },
    });
    record = {
      ...record,
      status: pipeline.status,
      failure: pipeline.failure,
      sessions: pipeline.sessions,
    };
  } finally {
    clearInterval(beat);
    try {
      await pruneRunTraces(dir);
    } catch (error) {
      console.error('[card]', (error as Error)?.message ?? error);
    }
    const current = ((await readJson(recordPath(dir))) ?? {}) as Partial<RunRecord>;
    const endedAt = Date.now();
    const failure: Failure | null = record.status === 'stopped'
      ? runStopFailure({
          resultStatus: undefined,
          stopReason: record.failure,
          settings,
          threadCheck: await failedCheck(dir, record.threadId),
        })
      : null;
    record = {
      ...current, card: card.identifier, title: card.title, startedAt, endedAt, status: record.status,
      playbook: record.playbook, go: go ?? null, worktree: worktree.path, failure,
      threadId: record.threadId, tokens: record.tokens,
      lastActivityAt: endedAt, heartbeatAt: endedAt,
      helpers: record.helpers,
      sessions: record.sessions,
    };
    await writeRecord(dir, record);
    if (record.status === 'stopped') await commentStop(card, failure);
    restoreHooks?.();
    if (dropWorktree({ repo, ...worktree })) await writeRecord(dir, { ...record, worktree: null });
  }
}

export async function executeCardRun({
  run,
  dir,
  card,
  startedAt,
  go,
  worktreePath,
  settings,
  homeRoot = HOME_ROOT,
  playbooksDir = PLAYBOOKS_DIR,
  allowMerge = false,
  requireHelper = false,
  initialRecord,
  currentThreadId = () => initialRecord?.threadId ?? null,
  getStopReason = () => null,
  setStopReason,
  onRecordUpdate,
  failedCheckFn = failedCheck,
  writeRecordFn = writeRecord,
}: {
  run: MCRun;
  dir: string;
  card: Card;
  startedAt: number;
  go: unknown;
  worktreePath: string | null;
  settings: CardRunSettings;
  homeRoot?: string;
  playbooksDir?: string;
  allowMerge?: boolean;
  requireHelper?: boolean;
  initialRecord?: RunRecord;
  currentThreadId?: () => string | null;
  getStopReason?: () => Failure | null;
  setStopReason?: (failure: Failure) => void;
  onRecordUpdate?: (record: RunRecord) => void;
  failedCheckFn?: (dir: string, threadId: unknown) => Promise<string | null>;
  writeRecordFn?: (dir: string, record: Record<string, unknown>) => Promise<void>;
}): Promise<RunRecord> {
  let record: RunRecord = initialRecord ?? {
    card: card.identifier,
    title: card.title,
    startedAt,
    endedAt: null,
    status: 'running',
    playbook: PLAYBOOK,
    go: go ?? null,
    worktree: worktreePath,
    failure: null,
    threadId: null,
    tokens: 0,
    lastActivityAt: startedAt,
    heartbeatAt: startedAt,
    helpers: [],
  };
  const helpers: HelperRecord[] = [...(record.helpers ?? [])];
  record.helpers = helpers;

  const persistHelpers = async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, HELPERS_FILE), helpers.map(h => `${JSON.stringify(h)}\n`).join(''));
  };

  let lastWrite = 0;
  const keepCurrent = async (force = false) => {
    record.lastActivityAt = Date.now();
    record.threadId = currentThreadId();
    onRecordUpdate?.(record);
    if (!force && record.lastActivityAt - lastWrite < BEAT_MS) return;
    lastWrite = record.lastActivityAt;
    await writeRecordFn(dir, record);
  };

  let localStopReason: Failure | null = null;
  const triggerLocalStop = (failure: Failure) => {
    if (!localStopReason) localStopReason = failure;
    setStopReason?.(failure);
    run.abort();
  };

  const knownPlaybooks = existsSync(playbooksDir) ? readPlaybooks(playbooksDir) : [];
  let assistantText = '';
  const recordDeclaredPlaybook = (candidate: string | null) => {
    if (!candidate) return;
    if (DISALLOWED_PLAYBOOKS.has(candidate)) {
      record.playbook = candidate;
      triggerLocalStop({
        check: `Disallowed playbook declared: ${candidate}`,
        detail: `Single-card runs must declare a working playbook, not ${candidate}.`,
      });
      return;
    }
    if (!record.playbook) record.playbook = candidate;
  };

  let status = 'stopped';
  let resultStatus: string | undefined;
  try {
    for await (const event of run) {
      if (event?.type === 'usage_update' && Number.isFinite(event.usage?.totalTokens)) {
        record.tokens += event.usage.totalTokens;
      }
      if (event?.type === 'message_update' && event.event?.type === 'text-delta' && typeof event.event.delta === 'string') {
        assistantText += event.event.delta;
        recordDeclaredPlaybook(extractDeclaredPlaybook(assistantText));
      }
      if (event?.type === 'tool_start') {
        const reason = stopListReason(event.toolName, event.args, { allowMerge });
        if (reason) {
          triggerLocalStop({
            check: `Stop-list action blocked: ${reason}`,
            detail: `Tool "${event.toolName}" attempted ${reason}.`,
          });
        }
        if ((event.toolName === 'task_write' || event.toolName === 'task_update') && event.args && typeof event.args === 'object') {
          const input = event.args as { tasks?: Array<{ content?: unknown; status?: unknown }>; content?: unknown; status?: unknown };
          const items = Array.isArray(input.tasks)
            ? input.tasks
            : typeof input.content === 'string'
              ? [{ content: input.content, status: input.status }]
              : null;
          if (items && knownPlaybooks.length > 0) {
            recordDeclaredPlaybook(playbookInPlay(items, knownPlaybooks));
          }
        }
      }
      if (event?.type === 'subagent_start') {
        const entry: HelperRecord = {
          toolCallId: event.toolCallId,
          agentType: event.agentType,
          kickoff: event.task,
          modelId: event.modelId,
          startedAt: Date.now(),
          endedAt: null,
          result: null,
          isError: false,
          durationMs: null,
        };
        helpers.push(entry);
        await persistHelpers();
        if (!hasValidHelperKickoff(event.task, homeRoot)) {
          triggerLocalStop({
            check: 'Helper started without required worker.md kickoff',
            detail: `Helper "${event.agentType}" kickoff must begin with: ${expectedHelperKickoffLine(homeRoot)}`,
          });
        }
        await keepCurrent(true);
      }
      if (event?.type === 'subagent_end') {
        const entry = helpers.findLast(h => h.toolCallId === event.toolCallId);
        if (entry) {
          entry.endedAt = Date.now();
          entry.result = event.result;
          entry.isError = event.isError;
          entry.durationMs = event.durationMs;
          await persistHelpers();
        }
        await keepCurrent(true);
      }
      if (event?.type === 'error') {
        console.error('[card]', (event as { error?: Error }).error?.message ?? 'session error');
      }
      await keepCurrent();
    }
    const result = await run.result;
    resultStatus = result?.status;
    if (typeof result?.text === 'string') {
      recordDeclaredPlaybook(extractDeclaredPlaybook(result.text));
    }
    if (!record.playbook) {
      const stepReports = (await readLines(join(dir, STEPS))) as StepReport[];
      const firstBook = stepReports.find(report => typeof report?.playbook === 'string' && report.playbook)?.playbook ?? null;
      recordDeclaredPlaybook(firstBook);
    }
    const finalReply = (typeof result?.text === 'string' && result.text.trim()) ? result.text : assistantText;
    record.lastReply = finalReply;
    if (!localStopReason && !getStopReason() && (resultStatus === 'completed' || resultStatus === 'done')) {
      const requiredRule = record.playbook ? playbooksRequiringHelper(playbooksDir).find(rule => rule.id === record.playbook) : undefined;
      if (requiredRule && helpers.length === 0) {
        localStopReason = {
          check: `did not follow pstack: ${record.playbook} requires a helper and none was started`,
          detail: requiredRule.line,
        };
      } else if (requireHelper && helpers.length === 0) {
        localStopReason = {
          check: `did not follow pstack: ${record.playbook || 'shipping'} requires a helper and none was started`,
          detail: 'This stage requires an independent helper subagent.',
        };
      }
    }
    const stop = localStopReason ?? getStopReason();
    status = !stop && (resultStatus === 'completed' || resultStatus === 'done') ? 'finished' : 'stopped';
  } catch (error) {
    console.error('[card]', (error as Error)?.message ?? error);
  }

  const stop = localStopReason ?? getStopReason();
  const threadCheck = status === 'stopped' && !stop && resultStatus !== 'timeout' && resultStatus !== 'max_turns'
    ? await failedCheckFn(dir, currentThreadId())
    : null;
  const failure = status === 'stopped'
    ? runStopFailure({ resultStatus, stopReason: stop, settings, threadCheck })
    : null;
  record = {
    ...record,
    status,
    failure,
    threadId: currentThreadId(),
    helpers,
  };
  onRecordUpdate?.(record);
  await writeRecordFn(dir, record);
  return record;
}

// The card says which check stopped it, in the same words the Run view uses. A failure here must
// never change the run's result, so it is logged and nothing more.
async function commentStop(card: Card, failure: Failure | null): Promise<void> {
  const text = failure?.check
    ? `This card stopped on the check "${failure.check}". The Run view names it too.`
    : 'This card stopped before it named a failing check. The Run view shows it stopped.';
  try {
    await postComment(card.identifier, text);
  } catch (error) {
    console.error('[card]', (error as Error)?.message ?? error);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
