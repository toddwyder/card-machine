// The project's PreToolUse hook for a card run. A run reports its step by writing its to-do list in
// the working playbook's own words, so this hook is where a report is accepted: an item that names
// no step of the playbook the list is written in is refused where the session writes it, before the
// Run view can be asked to draw it, and an item that names one is appended to the run's own record.
// Mastra runs this as a command because `.mastracode/hooks.json` names it; a session with no RUN_DIR
// set, which is every session a person opens by hand, is left alone to write whatever list it likes.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { playbookInPlay, playbookName, readPlaybooks, reportsIn, stepsOutsideThePlaybook } from '../dashboard/lib/run-view.ts';

type Payload = { tool_name?: unknown; tool_input?: unknown; cwd?: unknown };
type Written = { content?: unknown; status?: unknown };

const refused = (playbook: string, steps: string[], outside: string[]): never => {
  const named = steps.map(step => `- ${step}`).join('\n');
  const reason = [
    `This run's to-do list is ${playbookName(playbook)}'s own steps. These items name no step of it:`,
    ...outside.map(item => `- ${item}`),
    '',
    `Write the list as ${playbookName(playbook)}'s steps, word for word:`,
    named,
    '',
    'Keep one item per step and move it to in_progress while you work on it.',
  ].join('\n');
  process.stdout.write(`${JSON.stringify({ decision: 'block', reason })}\n`);
  process.exit(2);
};

const main = (): void => {
  const runDir = process.env.RUN_DIR;
  if (!runDir) return;

  let payload: Payload;
  try {
    payload = JSON.parse(readFileSync(0, 'utf8')) as Payload;
  } catch {
    return;
  }

  const written = writtenItems(payload);
  if (!written) return;

  const books = readPlaybooks();
  // The list names the playbook in play. A list naming no playbook's steps yet falls back to the
  // playbook Start declared, which is what the refusal below shows the session to copy from.
  const declared = process.env.RUN_PLAYBOOK;
  const inPlay = playbookInPlay(written, books) ?? (books.some(book => book.id === declared) ? declared! : null);
  if (!inPlay) return;
  const book = books.find(entry => entry.id === inPlay)!;

  const outside = stepsOutsideThePlaybook(written, inPlay, books);
  if (outside.length > 0) refused(inPlay, book.steps.map(step => step.text), outside);

  const at = Date.now();
  const accepted = reportsIn(written, books).reports
    .filter(report => report.playbook === inPlay)
    .map(report => ({
      at,
      playbook: inPlay,
      step: report.stepIndex + 1,
      text: book.steps[report.stepIndex].text,
      status: report.status,
    }));
  if (accepted.length === 0) return;

  mkdirSync(runDir, { recursive: true });
  appendFileSync(join(runDir, 'steps.jsonl'), accepted.map(report => `${JSON.stringify(report)}\n`).join(''));
};

// The items a tool call writes: a whole list for task_write, one item for task_update.
function writtenItems(payload: Payload): Written[] | null {
  const input = payload.tool_input as { tasks?: unknown; content?: unknown; status?: unknown } | null | undefined;
  if (payload.tool_name === 'task_update') {
    return typeof input?.content === 'string' ? [{ content: input.content, status: input.status }] : null;
  }
  return Array.isArray(input?.tasks) ? (input.tasks as Written[]) : null;
}

main();
