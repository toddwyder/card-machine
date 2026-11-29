// The project's PreToolUse hook for a card run. Start records the playbook the run follows, and the
// run's to-do list is that playbook's own steps, so an item that names no step of it is refused
// where the session writes it, before the Run view can be asked to draw it. Mastra runs this as a
// command because `.mastracode/hooks.json` names it; a session with no RUN_PLAYBOOK set, which is
// every session a person opens by hand, writes whatever list it likes.
import { readFileSync } from 'node:fs';
import { playbookName, readPlaybooks, stepsOutsideThePlaybook } from '../dashboard/lib/run-view.ts';

type Payload = { tool_name?: unknown; tool_input?: unknown };

// A block is a tool result the model reads and corrects from, so it says what the list may hold.
const refuse = (playbook: string, steps: string[], outside: string[]): never => {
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
  const playbook = process.env.RUN_PLAYBOOK;
  if (!playbook) return;
  const books = readPlaybooks();
  const book = books.find(entry => entry.id === playbook);
  if (!book) {
    // A playbook this repo no longer carries is not the session's mistake, so it writes freely.
    process.stderr.write(`No playbook named "${playbook}" to check the to-do list against.\n`);
    return;
  }
  const steps = book.steps.map(step => step.text);

  let payload: Payload;
  try {
    payload = JSON.parse(readFileSync(0, 'utf8')) as Payload;
  } catch {
    return;
  }

  const input = payload.tool_input as { tasks?: unknown; content?: unknown } | null | undefined;
  const written = payload.tool_name === 'task_update' ? [{ content: input?.content }] : input?.tasks;
  if (!Array.isArray(written)) return;

  const outside = stepsOutsideThePlaybook(written, playbook, books);
  if (outside.length > 0) refuse(playbook, steps, outside);
};

main();
