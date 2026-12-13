// Starts one stock Mastra Code session for a card, and resumes the same thread if the
// process dies. Everything inside the session — playbook, task list, helpers, checks,
// Babysit, Shipping — belongs to pstack, which the first message asks the session to follow.
// This file only reads the card, makes the checkout and the two folders a stock session
// looks in, hands it a scrubbed environment with a GitHub token for that card, runs the
// session, and keeps its thread id.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { MACHINE_TOKEN_PERMISSIONS, buildSandboxGitHubEnv, mintInstallationToken } from './github-app-identity.ts';
import { unitName } from './unit-runner.ts';

export const SKILL_FILE = '/home/ubuntu/home/.agents/skills/poteto-mode/SKILL.md';
export const DEFAULT_SETTINGS = '/home/ubuntu/.local/share/mastracode/settings.json';
export const MASTRACODE = '/home/ubuntu/.local/bin/mastracode';

/** The one message a first run sends: where pstack lives, then the card as Start wrote it. */
export function firstMessage(card: Card, worktree: string): string {
  return [
    `Read ${SKILL_FILE} in full and follow it.`,
    '',
    `Card: ${card.identifier} — ${card.title}`,
    card.url,
    '',
    `Repository: ${card.repo}`,
    `Worktree: ${worktree}`,
    '',
    card.description.trim(),
    '',
  ].join('\n');
}

/** The one message a resume sends. The transcript and the task list are already on the thread. */
export const CONTINUE_MESSAGE = 'Continue this card from where you are.';

export const cardSchema = z.object({
  identifier: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  url: z.string().min(1),
  repo: z.string().min(1),
});
export type Card = z.infer<typeof cardSchema>;

export interface RepoParts {
  owner: string;
  name: string;
}

/**
 * The owner and repository a card's `repo` names, read by splitting on `/` rather than by pattern.
 * GitHub scopes a token to both, and a guessed owner would mint one for whichever installation the
 * App listed first, so half a name is a refusal. A first segment with a dot is the host, not an
 * owner: GitHub names cannot contain one.
 */
export function repoParts(repo: string): RepoParts {
  const afterScheme = repo.includes('://') ? repo.slice(repo.indexOf('://') + 3) : repo;
  const segments = afterScheme.split('/').filter(segment => segment.length > 0);
  const path = segments[0]?.includes('.') ? segments.slice(1) : segments;
  const owner = path[0] ?? '';
  const named = path[1] ?? '';
  const name = named.endsWith('.git') ? named.slice(0, -'.git'.length) : named;
  if (!owner || !name) {
    throw new Error(`the card's repo ${repo} names no owner and repository: write https://github.com/<owner>/<repository>`);
  }
  return { owner, name };
}

/** The only thing a later run needs: the thread to continue, and the unit it belongs to. */
export const runRecordSchema = z.object({ threadId: z.string().min(1), unit: z.string().min(1) });
export type RunRecord = z.infer<typeof runRecordSchema>;

export interface LauncherPaths {
  runDir: string;
  card: string;
  worktree: string;
  home: string;
  appData: string;
  events: string;
  runFile: string;
}

export function launcherPaths(runDir: string): LauncherPaths {
  // Absolute, because `git -C <repo> worktree add` reads a relative path from the repo, not from here.
  const root = resolve(runDir);
  return {
    runDir: root,
    card: join(root, 'card.json'),
    worktree: join(root, 'worktree'),
    home: join(root, 'home'),
    appData: join(root, 'mastracode'),
    events: join(root, 'events.jsonl'),
    runFile: join(root, 'run.json'),
  };
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reads Start's card file. A card missing a field is refused, never guessed at. */
export function readCard(path: string): Card {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`the launcher needs a card at ${path}: ${reason(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`the card at ${path} is not JSON: ${reason(error)}`);
  }
  const result = cardSchema.safeParse(parsed);
  if (!result.success) {
    const fields = result.error.issues.map(issue => issue.path.join('.') || 'card').join(', ');
    throw new Error(`the card at ${path} is missing ${fields}`);
  }
  return result.data;
}

export function readRunRecord(path: string): RunRecord | null {
  if (!existsSync(path)) return null;
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`cannot read the run record at ${path}: ${reason(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`the run record at ${path} is not JSON: ${reason(error)}`);
  }
  const result = runRecordSchema.safeParse(parsed);
  if (!result.success) throw new Error(`the run record at ${path} names no thread to resume`);
  return result.data;
}

export function writeRunRecord(path: string, record: RunRecord): void {
  writeFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export interface WorktreeInput {
  repoRoot: string;
  worktree: string;
  branch: string;
  base?: string;
}

/** The checkout a card works in. A worktree that is already there is left exactly as it is. */
export function ensureWorktree(input: WorktreeInput): void {
  if (existsSync(join(input.worktree, '.git'))) return;
  const base = input.base ?? 'origin/main';
  const branchExists = git(input.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${input.branch}`]).status === 0;
  const args = branchExists
    ? ['worktree', 'add', input.worktree, input.branch]
    : ['worktree', 'add', '-b', input.branch, input.worktree, base];
  const result = git(input.repoRoot, args);
  if (result.status !== 0) {
    throw new Error(`git worktree add failed for ${input.branch}: ${(result.stderr ?? '').trim()}`);
  }
}

function git(repoRoot: string, args: string[]): { status: number | null; stderr?: string } {
  return spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' });
}

export interface HomeSources {
  agentsDir: string;
  mastracodeDir: string;
}

/** Where a session reads pstack and the plugin and hook lists on this host. */
export const HOST_HOME: HomeSources = {
  agentsDir: '/home/ubuntu/home/.agents',
  mastracodeDir: '/home/ubuntu/.mastracode',
};

/**
 * The stock lookup paths a session uses, without disabling or replacing anything.
 *
 * The operator's pstack models file is deliberately not copied. AGENTS.md keeps model lines in one
 * reader, `machine/models.ts`, and this file may not name the file. Without it pstack uses its own
 * defaults for helpers, which is what already happens here: the operator file names models this
 * host's model proxy does not serve.
 */
export function prepareHome(home: string, sources: HomeSources = HOST_HOME): void {
  const agents = join(home, '.agents');
  const mastracode = join(home, '.mastracode');
  mkdirSync(agents, { recursive: true, mode: 0o755 });
  mkdirSync(mastracode, { recursive: true, mode: 0o755 });
  link(join(sources.agentsDir, 'agents'), join(agents, 'agents'));
  link(join(sources.agentsDir, 'skills'), join(agents, 'skills'));
  copyFileSync(join(sources.mastracodeDir, 'plugins', 'plugins.json'), join(mastracode, 'plugins.json'));
  copyFileSync(join(sources.mastracodeDir, 'hooks.json'), join(mastracode, 'hooks.json'));
}

function link(target: string, path: string): void {
  if (existsSync(path)) return;
  symlinkSync(target, path);
}

/** The per-run app data folder, with settings the session cannot change behind the hash check. */
export function prepareSettings(appData: string, sourceSettings: string): string {
  mkdirSync(appData, { recursive: true, mode: 0o700 });
  const settings = join(appData, 'settings.json');
  copyFileSync(sourceSettings, settings);
  chmodSync(settings, 0o600);
  return settings;
}

export interface SessionRequest {
  threadId: string | null;
  prompt: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  eventsPath: string;
  onThread: (threadId: string) => void;
}

export interface SessionOutcome {
  threadId: string | null;
  completed: boolean;
}

export type Session = (request: SessionRequest) => Promise<SessionOutcome>;

export function sessionArgs(input: { threadId: string | null; prompt: string }): string[] {
  const args: string[] = [];
  if (input.threadId) args.push('--thread', input.threadId);
  args.push('-p', input.prompt, '--output', 'jsonl', '--permission-mode', 'auto');
  return args;
}

/** One line of `--output jsonl`, read for the two things the launcher needs and nothing else. */
export function readEvent(line: string): SessionOutcome | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const event = parsed as Record<string, unknown>;
  const type = event.type;
  if (type === 'thread_created') {
    const thread = event.thread;
    if (typeof thread !== 'object' || thread === null) return null;
    const id = (thread as Record<string, unknown>).id;
    return typeof id === 'string' && id ? { threadId: id, completed: false } : null;
  }
  if (type === 'result') {
    const id = event.threadId;
    return {
      threadId: typeof id === 'string' && id ? id : null,
      completed: event.status === 'completed',
    };
  }
  return null;
}

/** A run that ended any way other than completed gets its thread continued, once. */
export function shouldResume(outcome: SessionOutcome, resumedAtStart: boolean): boolean {
  return !outcome.completed && outcome.threadId !== null && !resumedAtStart;
}

/** Runs the session as a child process, tees every event to the run folder, and reads the thread id out of it. */
export const runSession: Session = request =>
  new Promise<SessionOutcome>((resolve, reject) => {
    const fd = openSync(request.eventsPath, 'a', 0o600);
    const decoder = new StringDecoder('utf8');
    let threadId: string | null = null;
    let completed = false;
    let pending = '';
    let announced = false;
    const note = (event: SessionOutcome | null): void => {
      if (!event) return;
      if (event.threadId) {
        threadId = event.threadId;
        if (!announced) {
          announced = true;
          request.onThread(event.threadId);
        }
      }
      if (event.completed) completed = true;
    };
    const child = spawn(MASTRACODE, sessionArgs(request), {
      cwd: request.cwd,
      env: request.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let closed = false;
    const finish = (): void => {
      if (closed) return;
      closed = true;
      closeSync(fd);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      writeSync(fd, chunk);
      process.stdout.write(chunk);
      pending += decoder.write(chunk);
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) note(readEvent(line));
    });
    child.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk));
    child.on('error', error => {
      finish();
      reject(error);
    });
    child.on('close', () => {
      pending += decoder.end();
      note(readEvent(pending));
      finish();
      resolve({ threadId, completed });
    });
  });

export interface StartRunOptions {
  session: Session;
  env: NodeJS.ProcessEnv;
}

/** The four decisions this file owns: first message or continue, save the thread, resume once. */
export async function startRun(paths: LauncherPaths, card: Card, options: StartRunOptions): Promise<{ record: RunRecord; completed: boolean }> {
  const unit = unitName(basename(paths.runDir), 'owner');
  const existing = readRunRecord(paths.runFile);
  let threadId = existing?.threadId ?? null;
  const save = (id: string): void => {
    threadId = id;
    writeRunRecord(paths.runFile, { threadId: id, unit });
  };
  const request = (prompt: string): SessionRequest => ({
    threadId,
    prompt,
    cwd: paths.worktree,
    env: options.env,
    eventsPath: paths.events,
    onThread: save,
  });

  const first = await options.session(request(existing ? CONTINUE_MESSAGE : firstMessage(card, paths.worktree)));
  if (first.threadId && first.threadId !== threadId) save(first.threadId);
  const resumedAtStart = existing !== null;
  if (shouldResume(first, resumedAtStart)) {
    const resumed = await options.session(request(CONTINUE_MESSAGE));
    if (resumed.threadId && resumed.threadId !== threadId) save(resumed.threadId);
    return { record: finalRecord(threadId, unit), completed: resumed.completed };
  }
  return { record: finalRecord(threadId, unit), completed: first.completed };
}

function finalRecord(threadId: string | null, unit: string): RunRecord {
  if (!threadId) throw new Error('the session ended before it named a thread: there is nothing to resume');
  return { threadId, unit };
}

/** The GitHub App keys this box keeps for the machine's bot: an id and a PEM, never printed. */
const KEYS_FILE = '/home/ubuntu/.config/julia-agents/keys.json';

const appKeysSchema = z.object({
  GITHUB_APP_ID: z.coerce.number().int().positive(),
  GITHUB_APP_PRIVATE_KEY: z.string().min(1),
});

/** The bot's App id and private key, or a refusal naming the field the file lacks. */
function readAppKeys(path: string = KEYS_FILE): { appId: number; privateKeyPem: string } {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`the launcher needs the GitHub App keys at ${path}: ${reason(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`the GitHub App keys at ${path} are not JSON: ${reason(error)}`);
  }
  const result = appKeysSchema.safeParse(parsed);
  if (!result.success) {
    const fields = result.error.issues.map(issue => issue.path.join('.') || 'keys').join(', ');
    throw new Error(`the GitHub App keys at ${path} are missing ${fields}`);
  }
  return { appId: result.data.GITHUB_APP_ID, privateKeyPem: result.data.GITHUB_APP_PRIVATE_KEY };
}

/** A token for this card's repository alone, carrying only what Build, Babysit and Shipping do. */
async function mintToken(repo: string): Promise<string> {
  const { owner, name } = repoParts(repo);
  const keys = readAppKeys();
  const minted = await mintInstallationToken({
    credentials: { appId: keys.appId, privateKeyPem: keys.privateKeyPem },
    permissions: MACHINE_TOKEN_PERMISSIONS,
    repositories: [name],
    owner,
  });
  return minted.token;
}

/**
 * The environment the session runs in: a `GH_TOKEN` already in the environment is used as it stands,
 * which is how the card-machine service will pass the token it minted; started by hand there is none,
 * so this mints one for the card's repository alone. Both go through the sandbox builder, so no App
 * key, 1Password variable or personal login reaches the session and `gh` reads its config from the
 * run folder. Only main() builds it; launch() takes the environment it is given and never falls back
 * to one of its own.
 */
export async function sessionEnv(paths: LauncherPaths, baseEnv: NodeJS.ProcessEnv = process.env): Promise<NodeJS.ProcessEnv> {
  const card = readCard(paths.card);
  const operatorToken = baseEnv.GH_TOKEN?.trim();
  const token = operatorToken || (await mintToken(card.repo));
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  Object.assign(env, buildSandboxGitHubEnv({ baseEnv, token, ghConfigDir: join(paths.home, '.config', 'gh') }));
  return env;
}

export interface LaunchInput {
  runDir: string;
  repoRoot: string;
  settingsSource?: string;
  env: NodeJS.ProcessEnv;
  session?: Session;
}

/** A whole run: checkout, home, settings, then the session and its resume. */
export async function launch(input: LaunchInput): Promise<{ record: RunRecord; completed: boolean }> {
  const paths = launcherPaths(input.runDir);
  const card = readCard(paths.card);
  ensureWorktree({ repoRoot: input.repoRoot, worktree: paths.worktree, branch: `card/${card.identifier}` });
  prepareHome(paths.home);
  prepareSettings(paths.appData, input.settingsSource ?? DEFAULT_SETTINGS);
  const env: NodeJS.ProcessEnv = { ...input.env, HOME: paths.home, MASTRA_APP_DATA_DIR: paths.appData, GIT_TERMINAL_PROMPT: '0' };
  return startRun(paths, card, { session: input.session ?? runSession, env });
}

const USAGE = 'usage: launcher.ts --run-dir <dir> [--repo <checkout>] [--settings <file>] [--dry-run]\n';

/** Strict: an unknown, malformed or repeated argument throws, so a misspelled --dry-run never starts a real run and a repeated --run-dir never picks a card silently. */
function readArgs(argv: string[]) {
  const { values, tokens } = parseArgs({
    args: argv,
    options: {
      'run-dir': { type: 'string' },
      repo: { type: 'string' },
      settings: { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
    tokens: true,
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new Error(`Option '--${token.name}' was given more than once`);
    seen.add(token.name);
  }
  return values;
}

/** By hand for now: `node machine/launcher.ts --run-dir <dir> [--repo <checkout>] [--settings <file>] [--dry-run]`. */
export async function main(argv: string[]): Promise<number> {
  let args: ReturnType<typeof readArgs>;
  try {
    args = readArgs(argv);
  } catch (error) {
    process.stderr.write(`${reason(error)}\n${USAGE}`);
    return 2;
  }
  const runDir = args['run-dir'];
  if (!runDir) {
    process.stderr.write(USAGE);
    return 2;
  }
  const paths = launcherPaths(runDir);
  if (args['dry-run']) {
    process.stdout.write(`dry run: nothing started\nrun folder: ${paths.runDir}\nworktree: ${paths.worktree}\n`);
    return 0;
  }
  const result = await launch({
    runDir,
    repoRoot: args.repo ?? process.cwd(),
    settingsSource: args.settings ?? DEFAULT_SETTINGS,
    env: await sessionEnv(paths),
  });
  process.stderr.write(`thread ${result.record.threadId} ${result.completed ? 'completed' : 'stopped'}\n`);
  return result.completed ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then(
    code => process.exit(code),
    error => {
      process.stderr.write(`${reason(error)}\n`);
      process.exit(1);
    },
  );
}
