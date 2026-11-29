// The Run view's model: the session Start opened in, one RunViewSnapshot out.
// Everything here is pure except reading the playbooks once at import. No clock, no network, so a
// test can pin every state and every warning without a browser or a run.
//
// The stage is the playbook the session is following, and the steps are that playbook's own steps.
// A to-do item is a report about a step, not a step of its own: the screen shows the step the item
// lands on, in the playbook's words, and an item that lands on no step of the playbook in play is
// not a step on screen at all. Start records the playbook it began, and that name holds for the
// whole run. Otherwise the stage is read from the words of the items: pstack writes the steps in
// its own words, so the id it gives them says nothing reliable. Each item votes for the playbook
// whose step it matches best; the step in hand decides, and failing that the last step written,
// which is how a session's list reads when it appends the next playbook instead of rewriting.

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readingReason } from './reading-reasons.mjs';

export type StepStatus = 'pending' | 'in_progress' | 'completed';

// One line of a playbook, with the two readings a to-do item is matched against.
export type PlaybookStep = { text: string; index: number; nameWords: Set<string>; words: Set<string> };

export type Playbook = { id: string; steps: PlaybookStep[] };

// A to-do item as the session wrote it. Its fields are read as they arrive, so they are unknown.
export type Task = { id?: string; content?: unknown; status?: unknown };

export type Step = { id: string; title: string; short: string; status: StepStatus; playbook: string };

export type Steps = {
  list: Step[];
  index: number | null;
  total: number;
  current: Step | null;
  stage: string;
};

export type Warning = { kind: string; title: string; text: string; subscription?: string };

// A subscription's reading as a caller offers it. Whatever it carries that is not a known short
// reason is replaced, so this stays a boundary type rather than something the screen redraws.
export type WindowReading = { window?: unknown; percentLeft?: unknown; resetsAt?: unknown };

export type SubscriptionReading = {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  readAt?: unknown;
  reason?: unknown;
  windows?: WindowReading[];
};

export type FoldedSubscription = {
  id: string;
  name: string;
  status: 'fresh' | 'unknown';
  readAt: number | null;
  reason?: string;
  windows?: { window: 'weekly' | 'five_hour'; percentLeft: number; resetsAt: number | null; low: boolean }[];
};

export type RunViewSettings = {
  stuckAfterMs: number;
  quotaLowPercent: number;
  burningFastTokensPerMinute: number;
};

// The record Start wrote and the session kept current, as read back from disk.
export type SessionRecord = {
  card?: unknown;
  title?: unknown;
  status?: string;
  startedAt?: unknown;
  endedAt?: unknown;
  lastActivityAt?: unknown;
  tokens?: unknown;
  tasks?: Task[] | null;
  playbook?: string | null;
  failure?: { check?: unknown; detail?: unknown } | null;
};

export type Run = {
  card: unknown;
  title: string;
  status: string;
  ended: null;
  startedAt: number | null;
  runningMs: number | null;
  stage: string;
  step: string | null;
  steps: Steps;
  usage: { tokens: number; dollarsEstimate: null };
};

export type RunViewSnapshot = {
  observedAt: number;
  run: Run | null;
  lastResult: { status: string; at: number | null } | null;
  subscriptions: FoldedSubscription[];
  warnings: Warning[];
};

// A run is in one of these at a time. The table is the only place a state becomes a word or a
// warning, so nothing downstream re-decides what "stuck" means.
export const RUN_STATES: Readonly<Record<string, string>> = Object.freeze({
  running: 'Running',
  waiting_for_you: 'Waiting for you',
  stuck: 'Stuck',
  stopped: 'Stopped',
  finished: 'Finished',
  ended_unknown: 'Ended, result unknown',
});

export const WARNING_TITLES: Readonly<Record<string, string>> = Object.freeze({
  stopped: 'Stopped',
  stuck: 'Stuck',
  ended_unknown: 'Ended without a result',
  quota_low: 'Quota low',
  burning_fast: 'Burning tokens fast',
});

export const WINDOW_LABELS: Readonly<Record<string, string>> = Object.freeze({ five_hour: '5-hour window', weekly: 'week' });

// A playbook's kebab-case name as a person reads it. The short words keep their own shape,
// because "Opens a PR" is not how anyone writes it.
const PLAYBOOK_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'bug-fix': 'Bug fix',
  'figure-it-out': 'Figure it out',
  'opening-a-pr': 'Opening a PR',
  'perf-issue': 'Perf issue',
  'visual-parity': 'Visual parity',
  'worktree-cleanup': 'Worktree cleanup',
  'multi-phase-plan': 'Multi-phase plan',
  'autonomous-run': 'Autonomous run',
  'autopilot-full': 'Autopilot-full',
  'autopilot-stack': 'Autopilot-stack',
  'session-pickup': 'Session pickup',
  'pause-safely': 'Pause safely',
  'runtime-forensics': 'Runtime forensics',
  'trace-forensics': 'Trace forensics',
  'authoring-a-skill': 'Authoring a skill',
});

export function playbookName(playbook: unknown): string {
  const id = String(playbook ?? '');
  if (!id) return '';
  if (PLAYBOOK_NAMES[id]) return PLAYBOOK_NAMES[id];
  return id.split('-').filter(Boolean).map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
}

const number = (value: unknown): number => (Number.isFinite(Number(value)) ? Number(value) : 0);

const STEP_PILL_CHARS = 42;

const STEP_STATUS: Readonly<Record<string, StepStatus>> = Object.freeze({ pending: 'pending', in_progress: 'in_progress', completed: 'completed' });

// Playbooks live in the skill, one file each, and are read once when this module loads. A stage
// word and a step's words must be compared the same way every time, so the reading is a constant.
// The folder is joined by hand rather than written as `new URL(..., import.meta.url)`: the build
// reads that form as an asset to bundle, and a folder of markdown is not one.
export const PLAYBOOKS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '.agents', 'skills', 'poteto-mode', 'playbooks');

// Words that carry no meaning on their own. Dropping them lets an item written as "Plan the
// slices" meet a playbook step that says "Plan the slices before building".
const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'into',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its', 'this', 'that', 'these', 'those',
  'as', 'if', 'then', 'than', 'so', 'but', 'not', 'no', 'do', 'does', 'did', 'can', 'will', 'must',
  'you', 'your', 'we', 'our', 'they', 'their', 'he', 'she', 'his', 'her', 'them', 'us', 'me', 'my',
  'each', 'every', 'any', 'all', 'own', 'use', 'uses', 'via', 'per',
]);

const words = (text: unknown): Set<string> => new Set(
  String(text ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length > 1 && !STOP_WORDS.has(word)),
);

const HEADING = /^#{1,6}\s/;
const NUMBERED = /^\d+[.)]\s+(.*)$/;
const BULLET = /^[-*]\s+(.*)$/;
const NOT_A_STEP = /^\*\*Reply:\*\*/;

// A markdown line with its emphasis and code marks taken out, so matching compares words.
const plain = (line: string): string => line.replace(/[`*_]/g, '').trim();

const firstSentence = (text: unknown): string => String(text ?? '').split(/(?<=[.!?])\s/)[0] ?? '';

/**
 * The steps of one playbook file, as a person reads them: its numbered list if it has one, else
 * its top-level bullets, else the sentences of its prose. Continuation lines belong to the step
 * above them, because a step's detail follows its first line.
 */
export function playbookSteps(text: unknown): string[] {
  const raw = String(text ?? '').split('\n');
  const numbered: string[][] = [];
  const bullets: string[][] = [];
  const paragraphs: string[][] = [];
  let paragraph: string[] = [];

  for (const line of raw) {
    if (HEADING.test(line) || NOT_A_STEP.test(line.trim())) continue;
    if (!line.trim()) {
      if (paragraph.length) paragraphs.push(paragraph);
      paragraph = [];
      continue;
    }
    const numberedMatch = NUMBERED.exec(line);
    if (numberedMatch) {
      numbered.push([plain(numberedMatch[1])]);
      continue;
    }
    const bulletMatch = BULLET.exec(line);
    if (bulletMatch) {
      bullets.push([plain(bulletMatch[1])]);
      continue;
    }
    // An indented line is detail for the step above it; a flush-left line is prose.
    if ((numbered.length || bullets.length) && /^\s+\S/.test(line)) {
      const holder = numbered.length ? numbered : bullets;
      holder.at(-1)?.push(plain(line));
      continue;
    }
    paragraph.push(line);
  }
  if (paragraph.length) paragraphs.push(paragraph);

  const joinSteps = (list: string[][]): string[] => list.map(parts => parts.join(' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (numbered.length) return joinSteps(numbered);
  if (bullets.length) return joinSteps(bullets);
  return paragraphs
    .flatMap(block => block.join(' ').split(/(?<=[.!?])\s+/))
    .map(plain)
    .filter(sentence => sentence.split(/\s+/).filter(Boolean).length >= 2);
}

export function readPlaybooks(dir: string = PLAYBOOKS_DIR): Playbook[] {
  return readdirSync(dir)
    .filter(name => name.endsWith('.md'))
    .map(name => name.slice(0, -3))
    .sort()
    .map(id => ({
      id,
      steps: playbookSteps(readFileSync(join(dir, `${id}.md`), 'utf8')).map((text, index) => ({
        text,
        index,
        // A step's name is its first sentence. The detail after it is advice about the step, and
        // a to-do item that names the step must still match it.
        nameWords: words(firstSentence(text)),
        words: words(text),
      })),
    }));
}

const PLAYBOOKS = readPlaybooks();

// A match scores on both readings at once: how much of the step's name the item carries, plus how
// much of the item the step carries. An item that is a step's whole name scores 2; an item with a
// session's own detail after it scores around 1. Half of one reading alone does not make a match.
const MATCH_SCORE = 1;
const MATCH_WORDS = 2;
const EPSILON = 1e-9;

type Match = { playbook: string; score: number; step: PlaybookStep | null };

const sharedWords = (a: Set<string>, b: Set<string>): number => {
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared;
};

// A word in a to-do item that only one playbook writes says which playbook the item is about.
function wordOwners(playbooks: Playbook[]): Map<string, Set<string>> {
  const owners = new Map<string, Set<string>>();
  for (const playbook of playbooks) {
    for (const step of playbook.steps) {
      for (const word of step.words) {
        const set = owners.get(word) ?? new Set();
        set.add(playbook.id);
        owners.set(word, set);
      }
    }
  }
  return owners;
}

/**
 * The playbooks whose step this item is about, best first. Two readings of the same pair of texts
 * are both allowed to win, because a to-do item is written either as the step's name or as that
 * name plus the session's own detail:
 *  - the item as a whole sitting inside one step ("Delegate the slice to a subagent" in a step
 *    that says the same and then keeps going), and
 *  - a step's name, its first sentence, sitting whole inside the item ("Verify on the matching
 *    surface: a real run showing…").
 * A step that several playbooks carry ("Run Opening a PR") gives its vote to each of them, so it
 * can never take a vote away from the playbook the rest of the list points at.
 */
function bestSteps(itemWords: Set<string>, playbooks: Playbook[]): Match[] {
  const matches: Match[] = [];
  let bestScore = 0;
  for (const playbook of playbooks) {
    let best: { step: PlaybookStep; score: number } | null = null;
    for (const step of playbook.steps) {
      const inName = sharedWords(itemWords, step.nameWords);
      const inWhole = sharedWords(itemWords, step.words);
      if (inWhole < MATCH_WORDS) continue;
      const score = inName / step.nameWords.size + inWhole / itemWords.size;
      if (!best || score > best.score) best = { step, score };
    }
    if (!best) continue;
    matches.push({ playbook: playbook.id, score: best.score, step: best.step });
    bestScore = Math.max(bestScore, best.score);
  }
  return matches.filter(match => match.score >= MATCH_SCORE && match.score >= bestScore - EPSILON);
}

// A one-word item ("Do it less.") is matched only by a word no other playbook writes.
function thinMatches(itemWords: Set<string>, playbooks: Playbook[], owners: Map<string, Set<string>>): Match[] {
  const word = [...itemWords][0];
  const owned = word ? owners.get(word) : undefined;
  if (!word || !owned || owned.size !== 1) return [];
  const id = [...owned][0] as string;
  const step = playbooks.find(playbook => playbook.id === id)?.steps.find(entry => entry.words.has(word)) ?? null;
  return [{ playbook: id, score: 1, step }];
}

// A pill holds the first sentence of the step, cut at a word boundary when that is still long.
function pillText(text: string): string {
  const sentence = text.split(/(?<=[.!?])\s/)[0].replace(/\.$/, '');
  if (sentence.length <= STEP_PILL_CHARS) return sentence;
  const head = sentence.slice(0, STEP_PILL_CHARS);
  return `${head.slice(0, head.lastIndexOf(' ')).trim()}…`;
}

/**
 * What one to-do item reports: the playbook step its words land on, and the state it says that
 * step is in. An item whose words land on no step of any playbook reports nothing, which is how a
 * session's own work item stays out of the run's steps.
 */
export type Report = { title: string; status: StepStatus; playbook: string; stepIndex: number; position: number };

export type Reports = { reports: Report[]; loose: string[] };

// A report is a session's word about a step, so the item has to be made of that step's words, not
// merely share some with it: "Walk the dog and verify on the same surface" lands on a step that
// says verify and the same surface, and it is not a report about that step. Nearly every word of
// the shorter side has to be in the other, which is true of a step copied in the playbook's own
// words, and of that text with a note added, but not of a sentence that only borrows a phrase.
const NAMED_SHARE = 0.8;

function names(itemWords: Set<string>, step: PlaybookStep): boolean {
  const shorter = Math.min(itemWords.size, step.words.size);
  if (shorter === 0) return false;
  return sharedWords(itemWords, step.words) / shorter >= NAMED_SHARE;
}

export function reportsIn(tasks: Task[] | null | undefined, playbooks: Playbook[] = PLAYBOOKS): Reports {
  const owners = wordOwners(playbooks);
  const reports: Report[] = [];
  const loose: string[] = [];
  (tasks ?? []).forEach((task, position) => {
    const title = String(task.content ?? '').trim();
    const itemWords = words(title);
    if (!title || itemWords.size === 0) return;
    const matches = itemWords.size < MATCH_WORDS
      ? thinMatches(itemWords, playbooks, owners)
      : bestSteps(itemWords, playbooks);
    const landed = matches.filter(match => match.step && names(itemWords, match.step));
    if (landed.length === 0) {
      loose.push(title);
      return;
    }
    const status = STEP_STATUS[String(task.status)] ?? 'pending';
    for (const match of landed) {
      reports.push({ title, status, playbook: match.playbook, stepIndex: (match.step as PlaybookStep).index, position });
    }
  });
  return { reports, loose };
}

/**
 * The to-do items that report no step of `playbook`, in the words the session wrote them. A session
 * following one playbook reports that playbook's steps; anything else it writes is its own work
 * item, which the Run view must never draw as a step and the session is refused when it writes.
 */
export function stepsOutsideThePlaybook(tasks: Task[] | null | undefined, playbook: string, playbooks: Playbook[] = PLAYBOOKS): string[] {
  const { reports } = reportsIn(tasks, playbooks);
  const inside = new Set(reports.filter(report => report.playbook === playbook).map(report => report.position));
  return (tasks ?? [])
    .map((task, position) => ({ position, title: String(task.content ?? '').trim() }))
    .filter(item => item.title && !inside.has(item.position))
    .map(item => item.title);
}

type Vote = { playbook: string; count: number; lastPosition: number };

/**
 * The run's steps: the playbook the session is following, its own steps in pstack's words, and the
 * step the run is on. This is the only place a step becomes a number, a word or a pill, so the
 * stage's name, the step's name and "step N of M" can never disagree.
 *
 * Each to-do item is a report about the step its words land on, and each report votes for that
 * step's playbook; the winner is the stage. The list is that playbook's own steps, so an item the
 * session wrote in its own words is never drawn as one, and the step in hand keeps the playbook's
 * name rather than the session's sentence about it.
 */
export function runSteps(tasks: Task[] | null | undefined, playbooks: Playbook[] = PLAYBOOKS, declared: string | null = null): Steps {
  const { reports } = reportsIn(tasks, playbooks);

  const votes = new Map<string, Vote>();
  for (const report of reports) {
    const vote = votes.get(report.playbook) ?? { playbook: report.playbook, count: 0, lastPosition: -1 };
    vote.count += 1;
    vote.lastPosition = Math.max(vote.lastPosition, report.position);
    votes.set(report.playbook, vote);
  }

  const mostVotes = (a: Vote, b: Vote): number => {
    if (a.count !== b.count) return b.count - a.count;
    if (a.lastPosition !== b.lastPosition) return b.lastPosition - a.lastPosition;
    return a.playbook.localeCompare(b.playbook);
  };
  // The step in hand says which playbook the run is in. With nothing in hand, the last step the
  // session wrote does, because a session appends the next playbook to its list rather than
  // rewriting it. Only when neither is written does the count of votes decide.
  const inHand = reports.findLast(report => report.status === 'in_progress');
  const focus = inHand ?? reports.at(-1);
  const wrote: Vote | undefined = focus
    ? [...new Set(reports.filter(report => report.position === focus.position).map(report => report.playbook))]
      .map(id => votes.get(id))
      .filter((vote): vote is Vote => Boolean(vote))
      .toSorted(mostVotes)[0]
    : [...votes.values()].toSorted(mostVotes)[0];
  // Start records the playbook its press began, and stock Autopilot-full runs the whole card as
  // that queue. A declared playbook is the stage until the run ends, even before the session has
  // written a step, so the screen never shows a blank stage or another playbook's name.
  const declaredPlaybook = declared && playbooks.some(entry => entry.id === declared) ? declared : null;
  const winner = declaredPlaybook ?? wrote?.playbook ?? null;
  const playbook = winner ? playbooks.find(entry => entry.id === winner) : undefined;

  const saidAbout = (index: number): StepStatus[] => reports
    .filter(report => report.playbook === winner && report.stepIndex === index)
    .map(report => report.status);
  const list: Step[] = (playbook?.steps ?? []).map((entry, position) => {
    const said = saidAbout(entry.index);
    const status: StepStatus = said.includes('in_progress') ? 'in_progress' : said.includes('completed') ? 'completed' : 'pending';
    return { id: `${playbook!.id}-${position + 1}`, title: entry.text, short: pillText(entry.text), status, playbook: playbook!.id };
  });
  const runningIndex = list.findIndex(step => step.status === 'in_progress');
  const passed = list.filter(step => step.status === 'completed').length;
  // With nothing in hand, the run is on the next step it has not passed, so a fresh run reads
  // "step 1 of 8" and a finished one reads its last step rather than none.
  const index = list.length === 0 ? null : runningIndex >= 0 ? runningIndex + 1 : Math.min(list.length, passed + 1);
  const current: Step | null = index === null ? null : list[index - 1] ?? null;
  const stage = playbookName(winner ?? '');
  return { list, index, total: list.length, current, stage };
}

function foldSubscriptions(subscriptions: SubscriptionReading[] | null | undefined, settings: RunViewSettings): FoldedSubscription[] {
  return (subscriptions ?? []).map(subscription => {
    const base: FoldedSubscription = { id: String(subscription.id ?? ''), name: String(subscription.name ?? subscription.id ?? 'Subscription'), status: subscription.status === 'fresh' ? 'fresh' : 'unknown', readAt: number(subscription.readAt) || null };
    // An unknown reading says why, in one of the four short reasons. Anything else a caller
    // offers (an error message, a status code) becomes "reading failed", so no provider text
    // can reach the browser through this field.
    if (base.status === 'unknown') return { ...base, reason: readingReason(subscription.reason) };
    const windows = Array.isArray(subscription.windows) ? subscription.windows : [];
    return {
      ...base,
      windows: windows.map(window => ({
        window: window.window === 'weekly' ? 'weekly' : 'five_hour',
        percentLeft: Math.round(number(window.percentLeft)),
        resetsAt: Number.isFinite(Number(window.resetsAt)) ? Number(window.resetsAt) : null,
        low: number(window.percentLeft) <= settings.quotaLowPercent,
      })),
    };
  });
}

// The warning measures what the whole run spends, not one call: a run's cost is the sum of many
// calls, and one large call on a long run is not the thing to catch.
function tokensPerMinute(tokens: number, runMs: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  const minutes = Math.max(1, (Number.isFinite(runMs) ? runMs : 0) / 60000);
  return Math.round(tokens / minutes);
}

type WarningArgs = {
  state: string | null;
  steps: { current: Step | null };
  failure?: { check?: unknown; detail?: unknown } | null;
  tokens?: number;
  runMs?: number;
  idleMs?: number | null;
  subscriptions: FoldedSubscription[];
  settings: RunViewSettings;
};

function deriveWarnings({ state, steps, failure = null, tokens = 0, runMs = 0, idleMs, subscriptions, settings }: WarningArgs): Warning[] {
  const warnings: Warning[] = [];
  // A failure can carry the reason itself, read back from the dead process's journal. It is
  // appended rather than replacing the sentence, so the state still says what happened.
  const detail = String(failure?.detail ?? '').trim();
  if (state === 'stopped') {
    const check = String(failure?.check ?? '').trim();
    const stopped = check
      ? `The run stopped at “${check}”.`
      : steps.current ? `The run stopped at “${steps.current.short}”.` : 'The run stopped before it finished.';
    warnings.push({ kind: 'stopped', title: WARNING_TITLES.stopped, text: detail ? `${stopped} ${detail}` : stopped });
  }
  if (state === 'ended_unknown') {
    const ended = 'The run ended without saying whether it finished or stopped.';
    warnings.push({
      kind: 'ended_unknown',
      title: WARNING_TITLES.ended_unknown,
      text: detail ? `${ended} ${detail}` : ended,
    });
  }
  if (state === 'stuck') {
    const minutes = Math.max(1, Math.round((idleMs ?? settings.stuckAfterMs) / 60000));
    warnings.push({ kind: 'stuck', title: WARNING_TITLES.stuck, text: `Nothing has happened in the run for ${minutes} minutes.` });
  }
  for (const subscription of subscriptions) {
    if (subscription.status !== 'fresh') continue;
    for (const window of subscription.windows ?? []) {
      if (!window.low) continue;
      warnings.push({
        kind: 'quota_low',
        title: WARNING_TITLES.quota_low,
        subscription: subscription.name,
        text: `${subscription.name}: ${window.percentLeft}% of this ${WINDOW_LABELS[String(window.window)]} left.`,
      });
    }
  }
  const burning = tokensPerMinute(tokens, runMs);
  if (burning > settings.burningFastTokensPerMinute) {
    warnings.push({
      kind: 'burning_fast',
      title: WARNING_TITLES.burning_fast,
      text: `The run is using ${burning.toLocaleString('en-GB')} tokens a minute.`,
    });
  }
  return warnings;
}

export function runState({ status = 'running', idleMs = null, settings }: { status?: string; idleMs?: number | null; settings: RunViewSettings }): string {
  if (status === 'finished') return 'finished';
  if (status === 'stopped') return 'stopped';
  if (status === 'unknown') return 'ended_unknown';
  if (idleMs !== null && settings && idleMs > settings.stuckAfterMs) return 'stuck';
  return 'running';
}

/**
 * Fold the session Start opened and the subscriptions' readings into one snapshot for the screen.
 * `session` is null when no card has been started, and the record of the last run otherwise.
 * Its `status` is 'running' while the run is live, then 'finished', 'stopped' or 'unknown'.
 */
export function foldRunView({ session = null, subscriptions = [], settings, now = Date.now() }: { session?: SessionRecord | null; subscriptions?: SubscriptionReading[]; settings: RunViewSettings; now?: number }): RunViewSnapshot {
  const foldedSubscriptions = foldSubscriptions(subscriptions, settings);
  if (!session) {
    return { observedAt: now, run: null, lastResult: null, subscriptions: foldedSubscriptions, warnings: deriveWarnings({ state: null, steps: { current: null }, tokens: 0, runMs: 0, idleMs: null, subscriptions: foldedSubscriptions, settings }) };
  }

  const startedAt = number(session.startedAt) || null;
  // The session's own last activity is when it last did something; the start is the fallback for
  // a record written before the first step.
  const lastActivityAt = Number.isFinite(Number(session.lastActivityAt)) && session.lastActivityAt !== null
    ? number(session.lastActivityAt)
    : startedAt;
  const idleMs = lastActivityAt === null ? null : Math.max(0, now - lastActivityAt);
  const steps = runSteps(session.tasks, PLAYBOOKS, session.playbook);
  const live = !session.endedAt && session.status === 'running';
  const state = runState({ status: live ? 'running' : session.status, idleMs, settings });
  // The rate covers the run's whole life so far, which is what the screen's token count shows.
  const tokens = number(session.tokens);
  const runMs = startedAt === null ? 0 : Math.max(0, now - startedAt);
  const warnings = deriveWarnings({ state, steps, failure: session.failure, tokens, runMs, idleMs, subscriptions: foldedSubscriptions, settings });
  const endedAt = number(session.endedAt) || null;

  if (!live) {
    return {
      observedAt: now,
      run: null,
      lastResult: { status: state, at: endedAt },
      subscriptions: foldedSubscriptions,
      warnings,
    };
  }

  return {
    observedAt: now,
    run: {
      card: session.card,
      title: String(session.title || session.card || 'A card'),
      status: state,
      ended: null,
      startedAt,
      runningMs: startedAt === null ? null : Math.max(0, now - startedAt),
      stage: steps.stage,
      // The step's name and the count come from the same lookup, so they cannot disagree.
      step: steps.current ? steps.current.short : null,
      steps,
      usage: { tokens: number(session.tokens), dollarsEstimate: null },
    },
    lastResult: null,
    subscriptions: foldedSubscriptions,
    warnings,
  };
}
