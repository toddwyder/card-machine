// The project's PostToolUse hook for a card run. Some of a run's work shows up only in what it does:
// opening a pull request is progress a to-do list may lag behind. This hook writes those actions
// down as they happen, so the Run view can set them beside the step the run reported and say when
// the two disagree. A session with no RUN_DIR set, which is every session a person opens by hand, is
// left alone.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

type Payload = { tool_name?: unknown; tool_input?: unknown };

// The work this hook recognises, and the kind it is recorded as. A command line is matched, not a
// tool name, because opening a pull request is a shell command whichever tool carries it.
const ACTIONS: Array<{ kind: string; pattern: RegExp }> = [
  { kind: 'pull_request', pattern: /\bgh\s+pr\s+create\b|\borigin\s+pr\s+create\b/ },
  { kind: 'pr_merge', pattern: /\bgh\s+pr\s+merge\b|\borigin\s+pr\s+merge\b/ },
];

const main = (): void => {
  const runDir = process.env.RUN_DIR;
  if (!runDir) return;

  let payload: Payload;
  try {
    payload = JSON.parse(readFileSync(0, 'utf8')) as Payload;
  } catch {
    return;
  }

  const input = payload.tool_input as { command?: unknown; cmd?: unknown } | null | undefined;
  const command = [input?.command, input?.cmd].find(value => typeof value === 'string');
  if (typeof command !== 'string') return;

  const matched = ACTIONS.filter(action => action.pattern.test(command));
  if (matched.length === 0) return;

  const at = Date.now();
  const summary = command.replace(/\s+/g, ' ').trim().slice(0, 200);
  mkdirSync(runDir, { recursive: true });
  appendFileSync(join(runDir, 'actions.jsonl'), matched.map(action => `${JSON.stringify({ at, kind: action.kind, summary })}\n`).join(''));
};

main();
