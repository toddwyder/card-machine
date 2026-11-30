// The Run view's model: the session Start opened in, one RunViewSnapshot out.
// Everything here is pure except reading the playbooks once at import. No clock, no network, so a
// test can pin every state and every warning without a browser or a run.
//
// The run reports its own steps, and it is the only thing that says where the work stands. A report
// is a to-do item that names a step in the playbook's own words; the playbook those items name is
// the playbook in play, and the screen draws that playbook's steps with the step last reported as
// the one the run is on. Nothing on screen is inferred from what else the run did: an action that
// proves later work never moves the step, it stands beside it as a disagreement, because a step the
// run never reported is not progress a screen may claim.

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readingReason } from './reading-reasons.mjs';

export type StepStatus = 'pending' | 'in_progress' | 'completed';

// One line of a playbook, with the words a report has to name it by. A step's name is its opening
// clause: the step goes on to give advice about itself, and a run that copies only the name is
// still reporting that step, in the playbook's words.
export type PlaybookStep = { text: string; index: number; name: string };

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
  // When the run last started reporting the step it is on, so the screen can say how long.
  since: number | null;
};

// One report the run made about a step, with the moment it made it. The record keeps every one of
// them, in order, so time on a step is read from what the run said rather than from when the
// screen happened to look.
// `step` is the step's number as a person reads it: 1 is the playbook's first step.
export type StepReport = { at: number; playbook: string; step: number; text: string; status: StepStatus };

// Something the run did that a person watching would want to see beside the step it reported.
export type RunAction = { at: number; kind: string; summary: string };

// An action that proves later work than the step the run last reported.
export type Disagreement = { at: number; summary: string; step: number | null; text: string };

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
  threadId?: string | null;
  // The step reports and the actions the run's hooks wrote into the session folder, oldest first.
  reports?: StepReport[];
  actions?: RunAction[];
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
  // How long the run has been reporting the step it is on.
  onStepMs: number | null;
  // The last thing the run did that the record kept, with how long ago it was.
  lastAction: { summary: string; at: number; ageMs: number } | null;
  disagreement: Disagreement | null;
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
  stuck: 'Possibly stuck',
  ended_unknown: 'Ended without a result',
  quota_low: 'Quota low',
  burning_fast: 'Burning tokens fast',
  disagree: 'Actions disagree with the step',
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

// Words that carry no meaning on their own are kept: the comparison is on whole names, so a word
// removed here would be a word a run's copy of the step still carries.
const keyOf = (text: unknown): string => plain(String(text ?? '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// A step's name is the clause before its first break; the rest of the step advises about it.
const NAME_BREAK = /[:;(,—]|\.\s|\.$|,/;

const nameOf = (text: string): string => keyOf(String(text).split(NAME_BREAK)[0]);

const HEADING = /^#{1,6}\s/;
const NUMBERED = /^\d+[.)]\s+(.*)$/;
const BULLET = /^[-*]\s+(.*)$/;
const NOT_A_STEP = /^\*\*Reply:\*\*/;

// A markdown line with its emphasis and code marks taken out, so matching compares words.
const plain = (line: string): string => line.replace(/[`*_]/g, '').trim();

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
        // A step's name is its opening clause. The detail after it is advice about the step, and a
        // report that copies the name, then adds its own note, still names that step.
        name: nameOf(text),
      })),
    }));
}

const PLAYBOOKS = readPlaybooks();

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

// A report names a step, in that step's own words. The run may copy the name and add a note of its
// own after it, and it may put the playbook's emphasis back, but a sentence that only borrows a
// phrase from the step ("walk the dog and verify on the same surface") names nothing: closeness is
// not a report, and the screen must never credit a step the run did not say it reached.
function namesStep(item: string, step: PlaybookStep): boolean {
  const key = keyOf(item);
  return key === step.name || key.startsWith(`${step.name} `);
}

export function reportsIn(tasks: Task[] | null | undefined, playbooks: Playbook[] = PLAYBOOKS): Reports {
  const reports: Report[] = [];
  const loose: string[] = [];
  (tasks ?? []).forEach((task, position) => {
    const title = String(task.content ?? '').trim();
    if (!title) return;
    // A step several playbooks carry ("Run Opening a PR") reports for each of them, so it can never
    // take a vote away from the playbook the rest of the list points at.
    const landed = playbooks.flatMap(playbook => (playbook.steps ?? [])
      .filter(step => namesStep(title, step))
      .map(step => ({ playbook: playbook.id, stepIndex: step.index })));
    if (landed.length === 0) {
      loose.push(title);
      return;
    }
    const status = STEP_STATUS[String(task.status)] ?? 'pending';
    for (const match of landed) reports.push({ title, status, playbook: match.playbook, stepIndex: match.stepIndex, position });
  });
  return { reports, loose };
}

/**
 * The playbook a written list reports, or null when its items name no playbook's steps. One item can
 * name steps of two playbooks when they share a step, so the playbook named by the most items wins;
 * the item last written decides a tie, because a session ends its list with the piece it is on.
 */
export function playbookInPlay(tasks: Task[] | null | undefined, playbooks: Playbook[] = PLAYBOOKS): string | null {
  const { reports } = reportsIn(tasks, playbooks);
  const covering = new Map<string, { playbook: string; count: number; lastPosition: number }>();
  for (const report of reports) {
    const entry = covering.get(report.playbook) ?? { playbook: report.playbook, count: 0, lastPosition: -1 };
    entry.count += 1;
    entry.lastPosition = Math.max(entry.lastPosition, report.position);
    covering.set(report.playbook, entry);
  }
  const best = [...covering.values()].sort((a, b) => b.count - a.count || b.lastPosition - a.lastPosition || a.playbook.localeCompare(b.playbook))[0];
  return best?.playbook ?? null;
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

/**
 * The run's steps: the playbook the run is reporting, its own steps in pstack's words, and the step
 * the run last reported. This is the only place a step becomes a number, a word or a pill, so the
 * stage's name, the step's name and "step N of M" can never disagree.
 *
 * Only a report moves the step. The playbook in play is the one the last report named; until the run
 * has reported anything, it is the playbook Start declared. A step the run called completed stays
 * completed, a step before the current one is done, and a step after it has not started, so the list
 * reads the way the run's own words read rather than the way an action elsewhere might imply.
 */
// The step a run last said it was working on. A written list carries every step at once, most of
// them not started, so the last line in the file is usually the last step rather than the one in
// hand. Only the newest word about the list counts: an older step left in hand is history once the
// run has reported later steps as done, and a word with nothing in hand is the highest step it
// reached.
const inHand = (reports: StepReport[]): StepReport | null => {
  const newest = Math.max(...reports.map(report => report.at));
  const block = reports.filter(report => report.at === newest);
  const working = block.filter(report => (STEP_STATUS[String(report.status)] ?? 'in_progress') === 'in_progress').at(-1);
  return working ?? block.reduce<StepReport | null>((high, report) => (high === null || report.step > high.step ? report : high), null);
};

export function runSteps(reports: StepReport[] | null | undefined, playbooks: Playbook[] = PLAYBOOKS, declared: string | null = null): Steps {
  // A report names a playbook and one of its steps. A step the playbook does not have is not a
  // report about anything, and the record holds only reports the playbook can carry.
  const said = (reports ?? []).filter((report) => {
    if (!Number.isFinite(report?.at)) return false;
    const playbook = playbooks.find(entry => entry.id === report?.playbook);
    return Boolean(playbook) && report.step >= 1 && report.step <= playbook!.steps.length;
  });
  const declaredPlaybook = declared && playbooks.some(entry => entry.id === declared) ? declared : null;
  const inPlay = said.at(-1)?.playbook ?? declaredPlaybook;
  const playbook = inPlay ? playbooks.find(entry => entry.id === inPlay) : undefined;
  const mine = said.filter(report => report.playbook === inPlay);

  const saidAbout = new Map<number, StepStatus>();
  for (const report of mine) saidAbout.set(report.step, STEP_STATUS[String(report.status)] ?? 'in_progress');

  const working = inHand(mine);
  const currentIndex: number | null = working?.step ?? null;
  // The clock on the step starts when the run first began reporting it, not at its latest word
  // about it: a run that says "still on step 3" has not started step 3 again. Reports written
  // together are one word about the whole list, so a block of them is the unit that is walked back.
  let since: number | null = null;
  if (currentIndex !== null) {
    const at_ = [...new Set(mine.map(report => report.at))].sort((left, right) => right - left);
    for (const at of at_) {
      const block = mine.filter(report => report.at === at);
      if (!block.some(report => report.step === currentIndex)) break;
      const onIt = block.some(report => report.step === currentIndex && (STEP_STATUS[String(report.status)] ?? 'in_progress') === 'in_progress');
      if (!onIt && since !== null) break;
      since = at;
    }
  }

  const list: Step[] = (playbook?.steps ?? []).map(entry => {
    const number = entry.index + 1;
    const said = saidAbout.get(number);
    const status: StepStatus = said
      ?? (currentIndex !== null && number < currentIndex ? 'completed' : 'pending');
    return { id: `${playbook!.id}-${number}`, title: entry.text, short: pillText(entry.text), status, playbook: playbook!.id };
  });
  const index = currentIndex === null || list.length === 0 ? null : Math.min(list.length, currentIndex);
  const current: Step | null = index === null ? null : list[index - 1] ?? null;
  return { list, index, total: list.length, current, stage: playbookName(inPlay ?? ''), since };
}

// The step that opens a pull request, read from the step's own name rather than from its detail:
// a step called "Spawn one owner per PR" is about owners, and its detail may mention opening one
// without the step being where a pull request is opened. A playbook of standing rules has no such
// step, and then a pull request is work its steps cannot account for.
const PR_STEP = /\bopen(ing|s)?\b[^,]*\b(pr|pull requests?)\b|\bpr\b[^,]*\bopen(ing|s)?\b/i;

const clockOf = (at: number): string => new Date(at).toISOString().slice(11, 16);

/**
 * The newest action that proves later work than the step the run last reported, or null. Opening a
 * pull request is work at the playbook's pull-request step: when the run's last report before it
 * named an earlier step, or named nothing, the record and the action tell different stories. The
 * disagreement is shown beside the run and never stops it.
 */
export function disagreement(reports: StepReport[] | null | undefined, actions: RunAction[] | null | undefined, playbook: Playbook | undefined): Disagreement | null {
  const opens = (actions ?? []).filter(action => action?.kind === 'pull_request' && Number.isFinite(action?.at));
  const action = opens.at(-1);
  if (!action) return null;

  const said = (reports ?? []).filter(report => Number.isFinite(report?.at) && report.at <= action.at);
  const reported = inHand(said);
  const steps = playbook?.steps ?? [];
  const prStep = steps.find(step => PR_STEP.test(step.name)) ?? null;

  if (reported && prStep && reported.playbook === playbook?.id && reported.step >= prStep.index + 1) return null;
  if (reported && !prStep && reported.playbook === playbook?.id) {
    return {
      at: action.at,
      summary: action.summary,
      step: reported.step,
      text: `The run opened a pull request at ${clockOf(action.at)} UTC while its last step report was step ${reported.step} of ${steps.length}, “${pillText(steps[reported.step - 1]?.text ?? reported.text)}”, which is not a report of opening one.`,
    };
  }
  if (!reported) {
    return {
      at: action.at,
      summary: action.summary,
      step: null,
      text: `The run opened a pull request at ${clockOf(action.at)} UTC before reporting a step.`,
    };
  }
  const current = steps[reported.step - 1];
  return {
    at: action.at,
    summary: action.summary,
    step: reported.step,
    text: `The run opened a pull request at ${clockOf(action.at)} UTC while its last step report was step ${reported.step} of ${steps.length}, “${current ? pillText(current.text) : reported.text}”, and the step that opens one is “${prStep ? pillText(prStep.text) : ''}”.`,
  };
}

/** The part of a run's record the disagreement is read from. */
export type RecordedRun = { reports?: StepReport[] | null; actions?: RunAction[] | null; playbook?: string | null };

/**
 * The same disagreement for a record read off disk, with the playbook resolved here. The run's own
 * heartbeat posts it to the card, and it must be the sentence the screen shows, so both call this.
 */
export function disagreementIn(session: RecordedRun | null | undefined): Disagreement | null {
  const reports = session?.reports ?? [];
  const playbookId = reports.at(-1)?.playbook ?? session?.playbook ?? null;
  return disagreement(reports, session?.actions, PLAYBOOKS.find(entry => entry.id === playbookId));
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
  disagreement?: Disagreement | null;
};

function deriveWarnings({ state, steps, failure = null, tokens = 0, runMs = 0, idleMs, subscriptions, settings, disagreement: mismatch = null }: WarningArgs): Warning[] {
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
  // A disagreement is not a warning about the run's health: it is the record and the actions
  // telling different stories. It stays on screen without changing the run's state.
  if (mismatch) warnings.push({ kind: 'disagree', title: WARNING_TITLES.disagree, text: mismatch.text });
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
  const steps = runSteps(session.reports, PLAYBOOKS, session.playbook ?? null);
  const live = !session.endedAt && session.status === 'running';
  const state = runState({ status: live ? 'running' : session.status, idleMs, settings });
  // The rate covers the run's whole life so far, which is what the screen's token count shows.
  const tokens = number(session.tokens);
  const runMs = startedAt === null ? 0 : Math.max(0, now - startedAt);
  const mismatch = disagreementIn(session);
  const actions = (session.actions ?? []).filter(action => Number.isFinite(action?.at));
  const newestAction = actions.at(-1) ?? null;
  const onStepMs = steps.since === null ? null : Math.max(0, now - steps.since);
  const warnings = deriveWarnings({ state, steps, failure: session.failure, tokens, runMs, idleMs, subscriptions: foldedSubscriptions, settings, disagreement: mismatch });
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
      onStepMs,
      lastAction: newestAction ? { summary: newestAction.summary, at: newestAction.at, ageMs: Math.max(0, now - newestAction.at) } : null,
      disagreement: mismatch,
      usage: { tokens: number(session.tokens), dollarsEstimate: null },
    },
    lastResult: null,
    subscriptions: foldedSubscriptions,
    warnings,
  };
}
