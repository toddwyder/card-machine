#!/usr/bin/env node
// Replays a recorded card session through the model the Run view draws, so what the screen would
// have shown can be held against what GitHub shows. A recording is one thread's to-do calls and
// the times it was active; the pull requests are the ground truth for the actions a run took,
// because these recordings carry no actions of their own.
//
// Usage: node scripts/replay-run.ts [--db <state.db> --thread <id> | --recording <file>]
//   [--prs <file>] [--every 60000]
//
// With a recording file no database is read, so the proof replays a kept recording in CI.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { foldRunView, playbookInPlay, readPlaybooks, reportsIn } from '../dashboard/lib/run-view.ts';
import type { RunAction, SessionRecord, StepReport, Task } from '../dashboard/lib/run-view.ts';
import { readRunViewSettings } from '../dashboard/lib/run-view-settings.mjs';

export type Call = { at: number; tool: string; tasks?: Task[]; id?: string; content?: string; status?: string };

// One thread as it was recorded: the calls that wrote its to-do list, and the times it did anything.
export type Recording = {
  thread: string;
  card: string;
  title: string;
  startedAt: number;
  endedAt: number;
  activity: number[];
  calls: Call[];
};

export type PullRequest = { number: number; title: string; createdAt: number };

export type Frame = {
  at: number;
  stage: string;
  index: number | null;
  total: number;
  onStepMs: number | null;
  state: string | null;
  warnings: string[];
  disagreement: string | null;
};

const here = dirname(fileURLToPath(import.meta.url));

const BOOKS = readPlaybooks();

const clock = (at: number): string => new Date(at).toISOString().slice(11, 16) + ' UTC';

const minutes = (ms: number | null): string => (ms === null ? 'none' : `${Math.round(ms / 60000)} min`);

// The list after each call, as the session left it. A task that is only moved keeps the words it
// was written with, because the run's words are what the record keeps.
export const listsAfter = (calls: Call[]): { at: number; tasks: Task[] }[] => {
  let tasks: Task[] = [];
  const out: { at: number; tasks: Task[] }[] = [];
  for (const call of calls) {
    if (call.tool === 'task_write') {
      tasks = (call.tasks ?? []).map((task, position) => ({ ...task, id: task.id ?? String(position) }));
    } else if (call.tool === 'task_update' || call.tool === 'task_complete') {
      const at = tasks.findIndex((task) => task.id === call.id);
      const moved: Task = { ...(at === -1 ? {} : tasks[at]), id: call.id ?? (at === -1 ? undefined : tasks[at].id) };
      if (typeof call.content === 'string') moved.content = call.content;
      moved.status = call.tool === 'task_complete' ? 'completed' : call.status ?? moved.status ?? 'pending';
      tasks = at === -1 ? [...tasks, moved] : tasks.map((task, position) => (position === at ? moved : task));
    } else {
      continue;
    }
    out.push({ at: call.at, tasks });
  }
  return out;
};

// The step reports the hook would have written for each call: one line per item that names a step
// of the playbook in play, and only when that item's step or status is new since the last call.
export const reportsFrom = (calls: Call[]): StepReport[] => {
  const reports: StepReport[] = [];
  let last = new Set<string>();
  for (const { at, tasks } of listsAfter(calls)) {
    const playbook = playbookInPlay(tasks, BOOKS);
    const book = BOOKS.find((candidate) => candidate.id === playbook);
    if (!book) {
      last = new Set();
      continue;
    }
    const said = reportsIn(tasks, BOOKS).reports.filter((report) => report.playbook === book.id);
    const mine = new Set<string>();
    for (const report of said) {
      const key = `${book.id} ${report.stepIndex + 1} ${report.status}`;
      mine.add(key);
      if (last.has(key)) continue;
      reports.push({
        at,
        playbook: book.id,
        step: report.stepIndex + 1,
        text: book.steps[report.stepIndex].text,
        status: report.status,
      });
    }
    last = mine;
  }
  return reports;
};

// The screen at one instant: the record up to that moment, and the moment itself.
const frameAt = (
  recording: Recording,
  reports: StepReport[],
  actions: RunAction[],
  settings: ReturnType<typeof readRunViewSettings>,
  at: number,
): Frame => {
  const upTo = reports.filter((report) => report.at <= at);
  const acted = actions.filter((action) => action.at <= at);
  const lastActivityAt = recording.activity.filter((when) => when <= at).at(-1) ?? recording.startedAt;
  const session: SessionRecord = {
    card: recording.card,
    title: recording.title,
    status: 'running',
    startedAt: recording.startedAt,
    endedAt: null,
    lastActivityAt,
    tokens: 0,
    tasks: [],
    reports: upTo,
    actions: acted,
  };
  const folded = foldRunView({ session, settings, now: at });
  const run = folded.run;
  return {
    at,
    stage: run?.stage ?? '',
    index: run?.steps.index ?? null,
    total: run?.steps.total ?? 0,
    onStepMs: run?.onStepMs ?? null,
    state: run?.status ?? null,
    warnings: folded.warnings.map((warning) => warning.kind),
    disagreement: run?.disagreement?.text ?? null,
  };
};

// One frame per minute, plus one at each moment the record moved, so a silence shows as silence.
export const framesOf = (
  recording: Recording,
  prs: PullRequest[],
  settings: ReturnType<typeof readRunViewSettings>,
  every = 60_000,
): Frame[] => {
  const reports = reportsFrom(recording.calls);
  const actions: RunAction[] = prs
    .filter((pr) => pr.createdAt >= recording.startedAt && pr.createdAt <= recording.endedAt)
    .sort((left, right) => left.createdAt - right.createdAt)
    .map((pr) => ({ at: pr.createdAt, kind: 'pull_request', summary: `#${pr.number} ${pr.title}` }));
  const marks = new Set<number>([recording.startedAt, recording.endedAt]);
  for (const report of reports) marks.add(report.at);
  for (const action of actions) marks.add(action.at);
  for (let at = recording.startedAt; at <= recording.endedAt; at += every) marks.add(at);
  return [...marks].sort((left, right) => left - right).map((at) => frameAt(recording, reports, actions, settings, at));
};

// Only the frames where something changed, since a minute-by-minute repeat of one step says nothing.
export const changes = (frames: Frame[]): Frame[] =>
  frames.filter((frame, at) => {
    if (at === 0) return true;
    const before = frames[at - 1];
    return (
      frame.stage !== before.stage
      || frame.index !== before.index
      || frame.state !== before.state
      || frame.warnings.join(',') !== before.warnings.join(',')
      || frame.disagreement !== before.disagreement
    );
  });

// Reading a kept recording: the calls and the activity times, and no database at all.
export const readRecording = (file: string): Recording => JSON.parse(readFileSync(resolve(file), 'utf8')) as Recording;

// Reading one thread out of a state.db: the tool calls that wrote its to-do list, and every
// message time, which is when the session last did anything.
export const recordingOf = async (db: string, thread: string): Promise<Recording> => {
  const { DatabaseSync } = await import('node:sqlite');
  const store = new DatabaseSync(db, { readOnly: true });
  try {
    const read = store.prepare('SELECT content, createdAt FROM mastra_messages WHERE thread_id = ? ORDER BY createdAt').all(thread) as { content: string; createdAt: string | number }[];
    const threadRow = store.prepare('SELECT title, createdAt, updatedAt FROM mastra_threads WHERE id = ?').get(thread) as { title?: string; createdAt?: string | number; updatedAt?: string | number } | undefined;
    const at = (value: unknown): number => (typeof value === 'number' ? value : Date.parse(String(value)));
    const activity: number[] = [];
    const when = (value: unknown): number | null => {
      const time = at(value);
      return Number.isFinite(time) && time > 0 ? time : null;
    };
    const calls: Call[] = [];
    for (const row of read) {
      const seen = when(row.createdAt);
      if (seen !== null) activity.push(seen);
      let content: { parts?: { type?: string; toolInvocation?: { toolName?: string; args?: Record<string, unknown> } }[] };
      try {
        content = JSON.parse(row.content);
      } catch {
        continue;
      }
      for (const part of content.parts ?? []) {
        if (part.type !== 'tool-invocation') continue;
        const name = part.toolInvocation?.toolName;
        if (!name || !['task_write', 'task_update', 'task_complete'].includes(name)) continue;
        const args = part.toolInvocation?.args ?? {};
        if (seen === null) continue;
        calls.push({
          at: seen,
          tool: name,
          tasks: Array.isArray(args.tasks) ? (args.tasks as Task[]) : undefined,
          id: typeof args.id === 'string' ? args.id : undefined,
          content: typeof args.content === 'string' ? args.content : undefined,
          status: typeof args.status === 'string' ? args.status : undefined,
        });
      }
    }
    const card = /JUL-\d+/.exec(String(threadRow?.title ?? ''))?.[0] ?? 'JUL-?';
    const began = when(threadRow?.createdAt) ?? activity[0] ?? Date.now();
    const ended = when(threadRow?.updatedAt) ?? activity.at(-1) ?? began;
    return {
      thread,
      card,
      title: String(threadRow?.title ?? ''),
      startedAt: began,
      endedAt: ended,
      activity: activity.sort((left, right) => left - right),
      calls: calls.sort((left, right) => left.at - right.at),
    };
  } finally {
    store.close();
  }
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const option = (name: string): string | undefined => {
    const at = args.indexOf(`--${name}`);
    return at === -1 ? undefined : args[at + 1];
  };
  const settings = readRunViewSettings(join(here, '..', 'dashboard', 'settings', 'run-view.json'));
  const recording = option('recording')
    ? readRecording(option('recording')!)
    : await recordingOf(option('db') ?? join(here, '..', '.artifacts', 'run-view', 'state.db'), option('thread')!);
  const prs = option('prs')
    ? (JSON.parse(readFileSync(resolve(option('prs')!), 'utf8')) as PullRequest[])
    : [];
  const every = Number(option('every') ?? 60_000);
  console.log(`thread ${recording.thread} · ${recording.card} · ${clock(recording.startedAt)} to ${clock(recording.endedAt)}`);
  console.log(`playbooks read: ${BOOKS.length} · reports: ${reportsFrom(recording.calls).length} · pull requests: ${prs.length}`);
  for (const frame of changes(framesOf(recording, prs, settings, every))) {
    console.log(
      clock(frame.at),
      `${frame.stage || '(no playbook)'} ${frame.index ?? '?'}/${frame.total || '?'}`,
      `on step ${minutes(frame.onStepMs)}`,
      frame.state ?? '(no run)',
      frame.warnings.length ? `warnings=${frame.warnings.join(',')}` : '',
      frame.disagreement ? `disagreement: ${frame.disagreement}` : '',
    );
  }
};

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
