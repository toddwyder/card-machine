// The hook is what makes a card run's to-do list its playbook's steps, so these tests drive it the
// way Mastra does: a JSON payload on stdin, a playbook named in RUN_PLAYBOOK, and the exit code.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readPlaybooks } from '../dashboard/lib/run-view.ts';

const hook = join(dirname(fileURLToPath(import.meta.url)), 'refuse-a-step-outside-the-playbook.ts');
const playbook = readPlaybooks().find(entry => entry.id === 'autopilot-full');
if (!playbook) throw new Error('The autopilot-full playbook is missing');
const steps = playbook.steps.map(step => step.text);

function run(payload: unknown, playbookNamed: string | null) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (playbookNamed === null) delete env.RUN_PLAYBOOK;
  else env.RUN_PLAYBOOK = playbookNamed;
  const result = spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), env, encoding: 'utf8' });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

function write(tasks: Array<{ content: string; status: string }>) {
  return { tool_name: 'task_write', tool_input: { tasks } };
}

test("a list that is the run's playbook steps, word for word, is accepted", () => {
  const list = steps.map((text, index) => ({ content: text, status: index === 0 ? 'in_progress' : 'pending' }));
  const result = run(write(list), 'autopilot-full');
  assert.equal(result.code, 0, result.err);
});

test('a step the playbook does not have is refused, and the refusal names the playbook', () => {
  const list = [{ content: 'Bake a chocolate cake', status: 'in_progress' }, { content: 'Walk the dog', status: 'pending' }];
  const result = run(write(list), 'autopilot-full');
  assert.equal(result.code, 2);
  const decision = JSON.parse(result.out) as { decision: string; reason: string };
  assert.equal(decision.decision, 'block');
  assert.match(decision.reason, /Autopilot-full/);
  assert.match(decision.reason, /Bake a chocolate cake/);
  assert.match(decision.reason, /Walk the dog/);
  // The model corrects itself from the refusal, so it carries every step it may write.
  for (const text of steps) assert.ok(decision.reason.includes(text), `the refusal is missing "${text}"`);
});

test('one step off the playbook refuses the whole list', () => {
  const list = [...steps.map(text => ({ content: text, status: 'pending' })), { content: 'Ask Todd which card title to use', status: 'pending' }];
  const result = run(write(list), 'autopilot-full');
  assert.equal(result.code, 2);
  assert.match((JSON.parse(result.out) as { reason: string }).reason, /Ask Todd which card title to use/);
});

test('a session with no playbook named writes whatever list it likes', () => {
  const result = run(write([{ content: 'Bake a chocolate cake', status: 'pending' }]), null);
  assert.equal(result.code, 0, result.err);
});

test('an update that renames a step off the playbook is refused, and a status change is not', () => {
  assert.equal(run({ tool_name: 'task_update', tool_input: { id: 'step-1', content: 'Water the plants' } }, 'autopilot-full').code, 2);
  assert.equal(run({ tool_name: 'task_update', tool_input: { id: 'step-1', status: 'completed' } }, 'autopilot-full').code, 0);
});
