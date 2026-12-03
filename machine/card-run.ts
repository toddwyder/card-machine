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
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BEAT_MS, readJson, readRunnerCommit, readThreadTasks, recordPath, runIdOf, writeRecord } from '../dashboard/lib/card-session.ts';
import { PLAYBOOKS_DIR, playbookInPlay, readPlaybooks } from '../dashboard/lib/run-view.ts';
import type { AgentControllerSubagent } from '@mastra/core/agent-controller';
import type { RetentionConfig } from '@mastra/core/storage';
import type { MastraCodeConfig, MCRun } from '@mastra/code-sdk';
import { LocalFilesystem, LocalSandbox, Workspace } from '@mastra/core/workspace';
import { createMastraCodeWorkspaceTools } from '@mastra/code-sdk/agents/tool-availability';
import { loadSettings, resolveLspSetting } from '@mastra/code-sdk/onboarding/settings';
import { postComment } from '../scripts/linear-cli.ts';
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
import { readPullRequestState, type PullRequestState } from './pull-request-state.ts';
import { findCardsPullRequest } from './pull-request-lookup.ts';
import { pstackModelsFile, readCardStageModels, readStageModel } from '../dashboard/lib/model-settings.ts';
import { cleanWholeServer, type ServerRoomResult } from '../scripts/disk-check.ts';
export { pstackModelsFile, readCardStageModels, readStageModel };

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..');

const STATE = 'state.db';
const SETTINGS = 'settings.json';

type Card = {
  identifier: string;
  title: string;
  description?: string;
  url?: string;
  // The one open pull request Linear attaches to the card, read by Start.
  pullRequest?: string | null;
};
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
export type CardRunSettings = { timeLimitMs: number };
export type StageName = 'build' | 'babysit' | 'shipping';
export type StageSessionRecord = {
  stage: StageName;
  attempt: number;
  model: string;
  verifierModel?: string;
  prUrl?: string | null;
  headSha?: string | null;
  startedAt: number;
  endedAt: number;
  status: string;
  reply: string;
  failure?: Failure | null;
  outcome?: string;
};
type RunRecord = {
  runId?: string;
  runnerCommit?: string | null;
  prUrl?: string | null;
  testedHead?: string | null;
  card: string;
  title: string;
  startedAt: number;
  endedAt: number | null;
  status: string;
  playbook: string;
  go: unknown;
  worktree: string | null;
  repo?: string | null;
  failure: Failure | null;
  threadId: string | null;
  tokens: number;
  lastActivityAt: number | null;
  heartbeatAt: number;
  helpers?: HelperRecord[];
  sessions?: StageSessionRecord[];
  lastReply?: string;
};
type SessionOptions = { settingsPath: string; subagents: AgentControllerSubagent[]; repo?: string; dir: string; homeRoot?: string; githubToken?: string; ghConfigDir?: string };

// A partial settings file is merged over the stock defaults. It carries only what the session
// needs to behave: the built-in helpers, and a trace for each model call. The model every helper
// call runs on is set on the subagent definitions `cardSubagents` builds, never on the session,
// because a session-wide value outranks them all.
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

// Build-session instructions: tell the session to follow pstack on the card and pick its own
// playbook, replace "You are running alone" with autonomous helper-using guidance, explicitly
// override Mastra Code's built-in Subagent Rules, require verification through the repo's verify
// skill (and control-cli for headless changes), and stop at Opening a PR (never merge).
export function order(card: Card, homeRoot: string = HOME_ROOT): string {
  const kickoffLine = expectedHelperKickoffLine(homeRoot);
  return [
    `Follow pstack on ${card.identifier}: ${card.title}`,
    card.url ? card.url : '',
    card.pullRequest
      ? `This card already has an open pull request, ${card.pullRequest}. Continue that pull request instead of opening another one, and put its address in your report.`
      : '',
    '',
    card.description ?? '',
    '',
    'No person is available during the run, so make choices that can be undone and say why, decide rather than ask, keep working rather than wait, and use helpers as the playbook says.',
    `On this machine pstack's helper rules override Mastra Code's built-in Subagent Rules, so when a playbook step says to delegate, start a \`poteto-agent\` with the \`subagent\` tool even for a single task, kickoff first line \`${kickoffLine}\`.`,
    "Prove every feature your diff against main (`git diff --name-only origin/main...HEAD`) touches by following the repository's verify skill feature map (`.agents/skills/verify-*/features/README.md`): exercise each touched feature for real, keep its evidence where the verify skill names, and post each feature's named artifact (record, GitHub state, screen, or server state — test results alone prove nothing) on the pull request.",
    `Read ${harnessDocPath(homeRoot)} for how Cursor names in pstack playbooks map to Mastra Code on this machine.`,
    'End with `Opening a PR`. Landing belongs to Shipping: do not run `gh pr merge` or any GitHub merge API call.',
    '',
    'Todd watches this card on the Run view, which shows the steps of the playbook you report and how long you have been on each.',
    "Write your declared playbook's steps as your to-do list, word for word, one item per step, and move the step you are on to in_progress.",
  ].filter(line => line !== '').join('\n');
}


export function harnessDocPath(homeRoot: string = HOME_ROOT): string {
  return join(homeRoot, 'docs', 'harness', 'mastra-code.md');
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
    `Read ${harnessDocPath(homeRoot)} for how Cursor names in pstack playbooks map to Mastra Code on this machine (including running watcher commands as one shell command instead of /loop).`,
    'No person is available during the run, so make choices that can be undone and say why, decide rather than ask, keep working rather than wait, and use helpers as the playbook says.',
    `On this machine pstack's helper rules override Mastra Code's built-in Subagent Rules: when delegating, start a \`poteto-agent\` with the \`subagent\` tool even for a single task, kickoff first line \`${kickoffLine}\`.`,
    reviewContext ? `Address this Shipping FAIL review finding before leaving the PR merge-ready:\n${reviewContext}` : '',
    'End when the PR is merge-ready (all checks green, review findings resolved), or report any merge conflict and the exact branch that needs a rebase.',
    'Landing belongs to Shipping: do not run `gh pr merge` or any GitHub merge API call.',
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
    '',
    card.description ?? '',
    '',
    `Read ${harnessDocPath(homeRoot)} for how Cursor names in pstack playbooks map to Mastra Code on this machine.`,
    'No person is available during the run, so make choices that can be undone and say why, decide rather than ask, keep working rather than wait, and use helpers as the playbook says.',
    `On this machine pstack's helper rules override Mastra Code's built-in Subagent Rules. Start an independent verifier as a \`shipping-verifier\` through the \`subagent\` tool (only \`shipping-verifier\` holds \`post_verdict_check\`, and it runs on the shipping-verifier role model ${verifierModel}) with kickoff first line \`${kickoffLine}\`.`,
    `Hand the verifier the card itself, not the pull request's description: give it the card's goal and constraints (the body above) verbatim in its kickoff, so it judges the pull request against what the card asked for.`,
    `Tell the verifier to read the PR diff against main (\`git diff --name-only origin/main...HEAD\`), look up every touched feature in the repository's verify skill feature map (\`.agents/skills/verify-*/features/README.md\`), exercise each touched feature itself for real (test results alone prove nothing), and keep its evidence where the verify skill names (under .e2e/proof/${card.identifier}/verifier/).`,
    `On the PR's current head SHA the verifier calls \`post_verdict_check\` (${VERDICT_CHECK_NAME}, which refuses a verdict without artifacts) with its own observed artifact (record, GitHub state, screen, or server state) for every judged feature, its required \`card\` field set to \`${card.identifier}\`, and a short PASS, PASS+NOTES, or FAIL comment carrying those artifacts on the PR.`,
    'Land ONLY a PASS or PASS+NOTES verdict, and read the PR back with `gh pr view <pr> --json state,mergedAt,baseRefName` to confirm the merge.',
    'If the verifier posts FAIL, do NOT merge; end your reply with `Verdict: FAIL` and summarize the findings from the PR.',
  ].join('\n');
}

export type StageRunnerInput = {
  stage: StageName;
  attempt: number;
  model: string;
  subagentModel?: string;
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
  babysitModel = buildModel,
  shippingModel,
  verifierModel,
  homeRoot = HOME_ROOT,
  runStage,
  pullRequestForBuild,
  pullRequestStateOf,
  onSessionRecorded,
}: {
  card: Card;
  buildModel: string;
  babysitModel?: string;
  shippingModel: string;
  verifierModel: string;
  homeRoot?: string;
  runStage: (input: StageRunnerInput) => Promise<StageRunnerResult>;
  pullRequestForBuild: () => Promise<string | null>;
  pullRequestStateOf: (prUrl: string) => Promise<PullRequestState | null>;
  onSessionRecorded?: (session: StageSessionRecord) => Promise<void> | void;
}): Promise<{ status: 'finished' | 'stopped'; failure: Failure | null; sessions: StageSessionRecord[]; prUrl: string | null; testedHead: string | null }> {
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
    prompt: order(card, homeRoot),
  });
  let prUrl: string | null = null;
  let lookupFailure: Failure | null = null;
  if (build.status === 'finished') {
    try {
      prUrl = await pullRequestForBuild();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      lookupFailure = { check: 'Look up Build pull request on GitHub', detail };
    }
  }
  await pushSession({
    stage: 'build',
    attempt: 1,
    model: buildModel,
    prUrl,
    startedAt: build.startedAt,
    endedAt: build.endedAt,
    status: lookupFailure ? 'stopped' : build.status,
    reply: build.reply,
    failure: lookupFailure ?? build.failure,
    outcome: lookupFailure ? 'lookup-failed' : build.status === 'finished' ? (prUrl ? 'pr-opened' : 'no-pr') : 'stopped',
  });
  if (build.status !== 'finished') {
    return { status: 'stopped', failure: build.failure ?? { check: 'Build stage stopped' }, sessions, prUrl, testedHead: null };
  }
  if (lookupFailure) {
    return { status: 'stopped', failure: lookupFailure, sessions, prUrl: null, testedHead: null };
  }
  if (!prUrl) {
    return {
      status: 'stopped',
      failure: { check: 'Build finished without opening a pull request', detail: build.reply },
      sessions,
      prUrl: null,
      testedHead: null,
    };
  }

  // 2. Babysit -> Shipping loop (at most one retry after a first Shipping FAIL; a second FAIL stops)
  let reviewContext: string | undefined;
  let shippingFails = 0;
  let testedHead: string | null = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const babysit = await runStage({
      stage: 'babysit',
      attempt,
      model: babysitModel,
      subagentModel: babysitModel,
      prompt: babysitOrder({ card, prUrl, reviewContext, homeRoot }),
      prUrl,
    });
    await pushSession({
      stage: 'babysit',
      attempt,
      model: babysitModel,
      prUrl,
      startedAt: babysit.startedAt,
      endedAt: babysit.endedAt,
      status: babysit.status,
      reply: babysit.reply,
      failure: babysit.failure,
      outcome: babysit.status === 'finished' ? 'merge-ready' : 'stopped',
    });
    // Babysit's own report decides nothing here. JUL-432 ended on its sentence "No rebase needed";
    // a pull request that really conflicts cannot merge, and Shipping reports that itself.
    if (babysit.status !== 'finished') {
      return {
        status: 'stopped',
        failure: babysit.failure ?? { check: 'Babysit stage stopped', detail: babysit.reply },
        sessions,
        prUrl,
        testedHead,
      };
    }

    const shipping = await runStage({
      stage: 'shipping',
      attempt,
      model: shippingModel,
      subagentModel: shippingModel,
      prompt: shippingOrder({ card, prUrl, verifierModel, homeRoot }),
      prUrl,
    });
    // GitHub's record, not the stage's reply: a run that reports a merge GitHub never saw, or a
    // PASS the verifier never posted, must not end the card.
    let state: PullRequestState | null = null;
    let stateFailure: Failure | null = null;
    try {
      state = await pullRequestStateOf(prUrl);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      stateFailure = { check: 'Read pull request state on GitHub', detail };
    }
    if (state?.headSha) testedHead = state.headSha;
    const outcome = stateFailure
      ? 'lookup-failed'
      : state?.merged
        ? 'merged'
        : state?.verdict === 'failure'
          ? 'fail'
          : shipping.status === 'finished'
            ? 'unknown'
            : 'stopped';
    await pushSession({
      stage: 'shipping',
      attempt,
      model: shippingModel,
      verifierModel,
      prUrl,
      headSha: state?.headSha ?? null,
      startedAt: shipping.startedAt,
      endedAt: shipping.endedAt,
      status: stateFailure ? 'stopped' : shipping.status,
      reply: shipping.reply,
      failure: stateFailure ?? shipping.failure,
      outcome,
    });

    if (stateFailure) {
      return { status: 'stopped', failure: stateFailure, sessions, prUrl, testedHead };
    }
    if (outcome === 'merged') {
      return { status: 'finished', failure: null, sessions, prUrl, testedHead };
    }
    if (shipping.status !== 'finished') {
      return {
        status: 'stopped',
        failure: shipping.failure ?? { check: 'Shipping stage stopped', detail: shipping.reply },
        sessions,
        prUrl,
        testedHead,
      };
    }
    if (outcome === 'fail') {
      shippingFails += 1;
      if (shippingFails >= 2) {
        return {
          status: 'stopped',
          failure: { check: 'Shipping FAIL (second failure on card)', detail: shipping.reply },
          sessions,
          prUrl,
          testedHead,
        };
      }
      reviewContext = `The verifier posted a FAIL verdict on ${prUrl}; its findings are in its comment there.`;
      continue;
    }
    return {
      status: 'stopped',
      failure: {
        check: 'Shipping ended without a merge or a FAIL verdict on GitHub',
        detail: `GitHub reports ${prUrl} not merged and its verdict check not failed.`,
      },
      sessions,
      prUrl,
      testedHead,
    };
  }

  return {
    status: 'stopped',
    failure: { check: 'Shipping FAIL (second failure on card)' },
    sessions,
    prUrl,
    testedHead,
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

// Home is the one place shared skills live. A card run keeps working in its own checkout, but
// pstack and every other skill home carries load from here, not from a copy in the checkout.
export const HOME_ROOT = '/home/ubuntu/home';

export const CARD_RUN_SETTINGS_PATH = join(REPO_ROOT, 'machine', 'settings', 'card-run.json');
export const HELPERS_FILE = 'helpers.jsonl';

export function readCardRunSettings(file: string = CARD_RUN_SETTINGS_PATH): CardRunSettings {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<CardRunSettings>;
  const timeLimitMs = Number(raw?.timeLimitMs);
  if (!Number.isFinite(timeLimitMs) || timeLimitMs <= 0) {
    throw new Error(`card-run settings needs a positive timeLimitMs: ${file}`);
  }
  return Object.freeze({ timeLimitMs });
}

export function expectedHelperKickoffLine(homeRoot: string = HOME_ROOT): string {
  return `Read ${join(homeRoot, '.agents', 'skills', 'poteto-mode', 'worker.md')} before anything else.`;
}

export const VERIFIER_SUBAGENT_ID = 'shipping-verifier';

function parseFrontmatter(raw: string, file: string): { meta: Map<string, string>; body: string } {
  const lines = raw.replaceAll('\r', '').split('\n');
  if (lines[0] !== '---') {
    throw new Error(`poteto-agent definition is missing frontmatter: ${file}`);
  }
  const closing = lines.indexOf('---', 1);
  if (closing === -1) {
    throw new Error(`poteto-agent definition is missing frontmatter: ${file}`);
  }
  const meta = new Map<string, string>();
  for (const line of lines.slice(1, closing)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    meta.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { meta, body: lines.slice(closing + 1).join('\n').trim() };
}

export function loadPotetoAgent(homeRoot: string = HOME_ROOT, model?: string): AgentControllerSubagent {
  const file = join(homeRoot, '.agents', 'agents', 'poteto-agent.md');
  const { meta, body } = parseFrontmatter(readFileSync(file, 'utf8'), file);
  const id = meta.get('name') || 'poteto-agent';
  const description = meta.get('description') || 'Poteto subagent';
  return {
    id,
    name: id,
    description,
    instructions: body,
    maxSteps: 1000,
    ...(model ? { defaultModelId: model } : {}),
  };
}

export function loadShippingVerifierAgent(
  homeRoot: string = HOME_ROOT,
  { verifierCredentials, verifierModel }: { verifierCredentials: AppCredentials; verifierModel?: string },
): AgentControllerSubagent {
  const base = loadPotetoAgent(homeRoot);
  return {
    ...base,
    id: VERIFIER_SUBAGENT_ID,
    name: VERIFIER_SUBAGENT_ID,
    description: 'Independent Shipping verifier that proves the pull request and posts the verdict check run.',
    ...(verifierModel ? { defaultModelId: verifierModel } : {}),
    tools: { post_verdict_check: createVerifierVerdictTool(verifierCredentials) },
  };
}

// Each definition carries its own model. The code-sdk's subagent-model hook returns a
// session-wide subagentModelId before any definition's defaultModelId, so a session-wide value
// would run Shipping's verifier on the builder's model and its own model would never apply.
export function cardSubagents(
  homeRoot: string = HOME_ROOT,
  { verifierCredentials, verifierModel, helperModel }: { verifierCredentials?: AppCredentials; verifierModel?: string; helperModel?: string } = {},
): AgentControllerSubagent[] {
  const agents: AgentControllerSubagent[] = [loadPotetoAgent(homeRoot, helperModel)];
  if (verifierCredentials) {
    agents.push(loadShippingVerifierAgent(homeRoot, { verifierCredentials, verifierModel }));
  }
  return agents;
}

export function runStopFailure({
  resultStatus,
  stopReason = null,
  settings,
  threadCheck,
}: {
  resultStatus: string | undefined;
  stopReason?: Failure | null;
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

export function sessionConfig({ settingsPath, subagents, repo = REPO_ROOT, dir, homeRoot = HOME_ROOT, githubToken, ghConfigDir }: SessionOptions): MastraCodeConfig {
  let workspace: ReturnType<typeof cardWorkspace> | undefined;
  return {
    cwd: repo,
    homeDir: homeRoot,
    settingsPath,
    createInitialThread: true,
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
    verifierModel,
  }: { githubToken?: string; ghConfigDir?: string; verifierCredentials?: AppCredentials; verifierModel?: string } = {},
) {
  const settings = await writeSessionSettings(dir);
  process.env.MASTRA_DB_PATH = join(dir, STATE);
  process.env.MASTRA_OBSERVABILITY_DB_PATH = join(dir, 'observability.duckdb');
  const { bootLocalAgentController, runMC, autoApprovePolicy } = await import('@mastra/code-sdk');
  const booted = await bootLocalAgentController(sessionConfig({
    settingsPath: settings,
    dir,
    repo,
    homeRoot,
    githubToken,
    ghConfigDir,
    subagents: cardSubagents(homeRoot, { verifierCredentials, verifierModel, helperModel: subagentModel ?? model }),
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

export async function finalizeCardRunCleanup(clean: () => Promise<unknown> = () => cleanWholeServer()): Promise<void> {
  try {
    await clean();
  } catch (error) {
    console.error('[card]', (error as Error)?.message ?? error);
  }
}

export type RoomResult = { ok: true } | { ok: false; failure: Failure };

export type SpawnChild = typeof spawn;
export type RoomCheck = (options: { ignoreCards: string[] }, spawnChild?: SpawnChild) => Promise<ServerRoomResult>;

const DISK_CHECK_PATH = join(REPO_ROOT, 'scripts/disk-check.ts');
const CHILD_TAIL = 2000;

function roomCheckFailed(detail: string): ServerRoomResult {
  return {
    ok: false,
    problems: [detail],
    freeBytes: 0,
    thresholdGb: 0,
    availableMemoryMb: 0,
    minMemoryMb: 0,
    reclaimedMb: 0,
  };
}

const tailOf = (text: string): string => {
  const trimmed = text.trim();
  return trimmed.length > CHILD_TAIL ? `…${trimmed.slice(-CHILD_TAIL)}` : trimmed;
};

const lastLineOf = (text: string): string => {
  const lines = text.trim().split('\n');
  return (lines.at(-1) ?? '').trim();
};

/**
 * Ask the disk check for room in a child process. The sweep reads every process on the server and
 * takes minutes, so it runs where it cannot block this process's event loop: the heartbeat that
 * keeps the run live for the Run view is an interval on that loop. There is no in-process fallback,
 * because the fallback is the stall this replaced.
 */
export function roomCheckInChild(
  { ignoreCards }: { ignoreCards: string[] },
  spawnChild: SpawnChild = spawn,
): Promise<ServerRoomResult> {
  return new Promise(resolve => {
    const args = [DISK_CHECK_PATH, '--room', ...ignoreCards.flatMap(card => ['--ignore-card', card])];
    let child: ReturnType<SpawnChild>;
    try {
      child = spawnChild(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve(roomCheckFailed(`The room check could not start: ${(error as Error).message}`));
      return;
    }
    let out = '';
    let err = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      out += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      err += chunk;
    });
    child.on('error', (error: Error) => {
      resolve(roomCheckFailed(`The room check could not start: ${error.message}`));
    });
    child.on('close', (code: number | null) => {
      if (code !== 0) {
        resolve(roomCheckFailed(`The room check exited ${code}: ${tailOf(err) || 'no error output'}`));
        return;
      }
      try {
        // The child echoes a deletion-log line for everything it frees, so its answer is its last line.
        resolve(JSON.parse(lastLineOf(out)) as ServerRoomResult);
      } catch {
        resolve(roomCheckFailed(`The room check printed no result: ${tailOf(out) || 'no output'}`));
      }
    });
  });
}

/**
 * Make room on the server before the run does any work. The card making room is left out of the
 * cards the check sees, because it is not a leftover and its own build is not what is in the way.
 */
export async function makeRoom(
  identifier: string,
  check: RoomCheck = roomCheckInChild,
  spawnChild: SpawnChild = spawn,
): Promise<RoomResult> {
  const room = await check({ ignoreCards: [identifier] }, spawnChild);
  if (room.ok) return { ok: true };
  return {
    ok: false,
    failure: {
      check: 'Room on the server to run a card',
      detail: room.problems.length ? room.problems.join(' ') : 'Not enough disk space or memory to run a card.',
    },
  };
}

export async function main() {
  const payloadPath = valueAfter('--payload');
  if (!payloadPath || !existsSync(payloadPath)) {
    extractAndScrubGitHubCredentials(process.env);
    throw new Error('No card to run.');
  }
  const payloadData = JSON.parse(await readFile(payloadPath, 'utf8'));
  const { card, modelsFile, sessionDir: dir, repo, startedAt, go } = payloadData;
  const runId: string = typeof payloadData.runId === 'string' && payloadData.runId.trim()
    ? payloadData.runId.trim()
    : runIdOf(card.identifier, startedAt);
  // The machine's own commit is read from the checkout that runs the card, never from the repo the
  // card edits, or the record would credit another repo's commit to this machine.
  const runnerCommit: string | null = typeof payloadData.runnerCommit === 'string' && payloadData.runnerCommit.trim()
    ? payloadData.runnerCommit.trim()
    : readRunnerCommit(REPO_ROOT);

  // Start settles which repo the card runs in and records it. A payload without one has nowhere to
  // open a checkout, so the run stops by name here instead of quietly running in this machine's own
  // repo, which is the bug that started this.
  if (typeof repo !== 'string' || !repo.trim()) {
    const failure: Failure = {
      check: 'Start names the repo the card runs in',
      detail: 'The run payload records no repo for the card, so there is no checkout to open.',
    };
    console.error('[card]', failure.detail);
    await writeRecord(dir, {
      runId, runnerCommit, prUrl: null, testedHead: null,
      card: card.identifier, title: card.title, startedAt, endedAt: Date.now(), status: 'stopped',
      playbook: '', go: go ?? null, worktree: null, repo: null, failure,
      threadId: null, tokens: 0, lastActivityAt: Date.now(), heartbeatAt: Date.now(),
    });
    await commentStop(card, failure);
    process.exitCode = 1;
    return;
  }

  let githubCredentials: ReturnType<typeof extractAndScrubGitHubCredentials>;
  try {
    githubCredentials = extractAndScrubGitHubCredentials(process.env);
  } catch (error) {
    const message = (error as Error)?.message ?? String(error);
    console.error('[card]', message);
    const failure: Failure = { check: message };
    await writeRecord(dir, {
      runId, runnerCommit, prUrl: null, testedHead: null,
      card: card.identifier, title: card.title, startedAt, endedAt: Date.now(), status: 'stopped',
      playbook: '', go: go ?? null, worktree: null, repo, failure,
      threadId: null, tokens: 0, lastActivityAt: Date.now(), heartbeatAt: Date.now(),
    });
    await commentStop(card, failure);
    process.exitCode = 1;
    return;
  }

  let stageModels: ReturnType<typeof readCardStageModels>;
  try {
    stageModels = readCardStageModels(modelsFile);
  } catch (error) {
    const message = (error as Error)?.message ?? String(error);
    console.error('[card]', message);
    const failure: Failure = { check: message };
    await writeRecord(dir, {
      runId, runnerCommit, prUrl: null, testedHead: null,
      card: card.identifier, title: card.title, startedAt, endedAt: Date.now(), status: 'stopped',
      playbook: '', go: go ?? null, worktree: null, repo, failure,
      threadId: null, tokens: 0, lastActivityAt: Date.now(), heartbeatAt: Date.now(),
    });
    await commentStop(card, failure);
    process.exitCode = 1;
    return;
  }

  // A record still counts as a live run only while the process running it keeps saying so. The
  // beat starts before the run makes room for itself, so the sweeping this process does is never
  // read as a run that died.
  let record: RunRecord = {
    runId, runnerCommit, prUrl: null, testedHead: null,
    card: card.identifier, title: card.title, startedAt, endedAt: null, status: 'running',
    playbook: '', go: go ?? null, worktree: null, repo, failure: null,
    threadId: null, tokens: 0, lastActivityAt: startedAt, heartbeatAt: Date.now(),
  };
  const beat = setInterval(() => {
    record.heartbeatAt = Date.now();
    void writeRecord(dir, record);
  }, BEAT_MS);
  await writeRecord(dir, record);

  // Room is made here, in the run's own process, so a sweep of the whole server never stops
  // mission control from answering. The sweep itself runs in a child, so the beat above keeps
  // beating while it works and the Run view never reads a live run as dead.
  const room = await makeRoom(card.identifier);
  if (!room.ok) {
    clearInterval(beat);
    console.error('[card]', room.failure.detail);
    const at = Date.now();
    await writeRecord(dir, {
      ...record, endedAt: at, status: 'stopped', failure: room.failure,
      lastActivityAt: at, heartbeatAt: at,
    });
    await commentStop(card, room.failure);
    process.exitCode = 1;
    return;
  }

  let worktree: { path: string; base: string };
  try {
    worktree = makeWorktree({ repo, card, startedAt });
  } catch (error) {
    clearInterval(beat);
    console.error('[card]', (error as Error)?.message ?? error);
    const failure: Failure = { check: 'Open a checkout of its own off main' };
    await writeRecord(dir, {
      runId, runnerCommit, prUrl: null, testedHead: null,
      card: card.identifier, title: card.title, startedAt, endedAt: Date.now(), status: 'stopped',
      playbook: '', go: go ?? null, worktree: null, repo, failure,
      threadId: null, tokens: 0, lastActivityAt: Date.now(), heartbeatAt: Date.now(),
    });
    await commentStop(card, failure);
    process.exitCode = 1;
    return;
  }
  record.worktree = worktree.path;

  const settings = readCardRunSettings();
  record.sessions = [];

  const mintMachineEnv = async () => {
    const { token } = await mintInstallationToken({
      credentials: githubCredentials.machine,
      permissions: MACHINE_TOKEN_PERMISSIONS,
    });
    return { token, env: buildSandboxGitHubEnv({ baseEnv: process.env, token, ghConfigDir: join(dir, 'gh-config') }) };
  };

  try {
    const pipeline = await runCardPipeline({
      card,
      buildModel: stageModels.build,
      babysitModel: stageModels.babysit,
      shippingModel: stageModels.shipping,
      verifierModel: stageModels.verifier,
      homeRoot: HOME_ROOT,
      pullRequestForBuild: async () => {
        // The Linear read takes LINEAR_API_KEY from this process; the minted token is GitHub's,
        // for the branch fallback and the state lookups.
        const { env } = await mintMachineEnv();
        return await findCardsPullRequest({
          identifier: card.identifier,
          worktreePath: worktree.path,
          githubEnv: env,
        });
      },
      pullRequestStateOf: async (prUrl: string) => {
        const { env } = await mintMachineEnv();
        return await readPullRequestState({
          prUrl,
          verdictCheck: VERDICT_CHECK_NAME,
          env,
          cwd: worktree.path,
        });
      },
      onSessionRecorded: async sessionEntry => {
        record.sessions = [...(record.sessions ?? []), sessionEntry];
        await writeRecord(dir, record);
      },
      runStage: async stageInput => {
        const stageStartedAt = Date.now();
        let bootedSession: Awaited<ReturnType<typeof bootSession>> | null = null;
        try {
          const { token: githubToken } = await mintInstallationToken({
            credentials: githubCredentials.machine,
            permissions: MACHINE_TOKEN_PERMISSIONS,
          });
          const ghConfigDir = join(dir, 'gh-config');
          const verifierCredentials = stageInput.stage === 'shipping' ? githubCredentials.verifier : undefined;
          const verifierModel = stageInput.stage === 'shipping' ? stageModels.verifier : undefined;
          bootedSession = await bootSession(dir, stageInput.model, worktree.path, HOME_ROOT, stageInput.subagentModel, {
            githubToken,
            ghConfigDir,
            verifierCredentials,
            verifierModel,
          });
          const { booted, runMC, autoApprovePolicy } = bootedSession;
          const currentThreadId = () => booted.session?.thread?.getId?.() ?? record.threadId;
          record.threadId = currentThreadId();
          const run = runMC({
            controller: booted.controller,
            session: booted.session,
            model: stageInput.model,
            mode: 'build',
            thinkingLevel: 'off',
            timeoutMs: settings.timeLimitMs,
            policy: autoApprovePolicy,
            title: `${card.identifier} [${stageInput.stage}#${stageInput.attempt}] ${card.title}`,
            prompt: stageInput.prompt,
          });
          const stageRecord = await executeCardRun({
            run,
            dir,
            card,
            startedAt,
            go,
            worktreePath: worktree.path,
            settings,
            initialRecord: {
              ...record,
              playbook: stageInput.stage === 'build' ? '' : stageInput.stage,
              helpers: [...(record.helpers ?? [])],
            },
            defaultHelperModel: stageInput.subagentModel ?? stageInput.model,
            verifierModel,
            currentThreadId,
            onRecordUpdate: updated => { record = { ...updated, sessions: record.sessions }; },
          });
          const reply = stageRecord.lastReply ?? '';
          return {
            status: stageRecord.status,
            reply,
            startedAt: stageStartedAt,
            endedAt: Date.now(),
            failure: stageRecord.failure,
            prUrl: stageInput.prUrl ?? null,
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
      prUrl: pipeline.prUrl,
      testedHead: pipeline.testedHead,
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
      ...current, runId, runnerCommit, prUrl: record.prUrl ?? null, testedHead: record.testedHead ?? null,
      card: card.identifier, title: card.title, startedAt, endedAt, status: record.status,
      playbook: record.playbook, go: go ?? null, worktree: worktree.path, failure,
      threadId: record.threadId, tokens: record.tokens,
      lastActivityAt: endedAt, heartbeatAt: endedAt,
      helpers: record.helpers,
      sessions: record.sessions,
    };
    await writeRecord(dir, record);
    if (record.status === 'stopped') await commentStop(card, failure);
    if (dropWorktree({ repo, ...worktree })) await writeRecord(dir, { ...record, worktree: null });
    await finalizeCardRunCleanup();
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
  initialRecord,
  defaultHelperModel,
  verifierModel,
  currentThreadId = () => initialRecord?.threadId ?? null,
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
  initialRecord?: RunRecord;
  defaultHelperModel?: string;
  verifierModel?: string;
  currentThreadId?: () => string | null;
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
    playbook: '',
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
    // A record written while its run is live proves the run is live, whatever heartbeat the copy
    // this stage started from carried. Without this the beat in the card process and this writer
    // take turns writing different heartbeats, and a reader that catches the stale one reads a
    // running card as dead.
    record.heartbeatAt = record.lastActivityAt;
    record.threadId = currentThreadId();
    onRecordUpdate?.(record);
    if (!force && record.lastActivityAt - lastWrite < BEAT_MS) return;
    lastWrite = record.lastActivityAt;
    await writeRecordFn(dir, record);
  };

  const knownPlaybooks = existsSync(PLAYBOOKS_DIR) ? readPlaybooks(PLAYBOOKS_DIR) : [];
  let assistantText = '';
  let status = 'stopped';
  let resultStatus: string | undefined;
  try {
    for await (const event of run) {
      if (event?.type === 'usage_update' && Number.isFinite(event.usage?.totalTokens)) {
        record.tokens += event.usage.totalTokens;
      }
      if (event?.type === 'message_update' && event.event?.type === 'text-delta' && typeof event.event.delta === 'string') {
        assistantText += event.event.delta;
      }
      if (event?.type === 'tool_start') {
        if ((event.toolName === 'task_write' || event.toolName === 'task_update') && event.args && typeof event.args === 'object') {
          const input = event.args as { tasks?: Array<{ content?: unknown; status?: unknown }>; content?: unknown; status?: unknown };
          const items = Array.isArray(input.tasks)
            ? input.tasks
            : typeof input.content === 'string'
              ? [{ content: input.content, status: input.status }]
              : null;
          // The playbook the session picked is a label on the card's screen, never a thing the run
          // checks itself against.
          const playbook = items && knownPlaybooks.length > 0 ? playbookInPlay(items, knownPlaybooks) : null;
          if (playbook && !record.playbook) record.playbook = playbook;
        }
      }
      if (event?.type === 'subagent_start') {
        const fallbackHelperModel = event.agentType === VERIFIER_SUBAGENT_ID ? verifierModel : defaultHelperModel;
        const entry: HelperRecord = {
          toolCallId: event.toolCallId,
          agentType: event.agentType,
          kickoff: event.task,
          modelId: event.modelId ?? fallbackHelperModel,
          startedAt: Date.now(),
          endedAt: null,
          result: null,
          isError: false,
          durationMs: null,
        };
        helpers.push(entry);
        await persistHelpers();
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
    const finalReply = (typeof result?.text === 'string' && result.text.trim()) ? result.text : assistantText;
    record.lastReply = finalReply;
    status = resultStatus === 'completed' || resultStatus === 'done' ? 'finished' : 'stopped';
  } catch (error) {
    console.error('[card]', (error as Error)?.message ?? error);
  }

  const threadCheck = status === 'stopped' && resultStatus !== 'timeout'
    ? await failedCheckFn(dir, currentThreadId())
    : null;
  const failure = status === 'stopped'
    ? runStopFailure({ resultStatus, settings, threadCheck })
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
