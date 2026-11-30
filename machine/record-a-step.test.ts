// The hook is what makes a card run report its step in the working playbook's own words, so these
// tests drive it the way Mastra does: a JSON payload on stdin, a run directory in RUN_DIR, and the
// exit code. What a session writes is the run's step report, so the record it leaves is checked too.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readPlaybooks } from '../dashboard/lib/run-view.ts';

const hook = join(dirname(fileURLToPath(import.meta.url)), 'record-a-step.ts');
const books = readPlaybooks();
const book = (id: string) => {
  const found = books.find(entry => entry.id === id);
  if (!found) throw new Error(`The ${id} playbook is missing`);
  return found;
};
const stepsOf = (id: string) => book(id).steps.map(step => step.text);

function run(payload: unknown, { declared = 'autopilot-full', dir }: { declared?: string | null; dir?: string } = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.RUN_PLAYBOOK;
  delete env.RUN_DIR;
  if (declared !== null) env.RUN_PLAYBOOK = declared;
  if (dir) env.RUN_DIR = dir;
  const result = spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), env, encoding: 'utf8' });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

const write = (tasks: Array<{ content: string; status: string }>) => ({ tool_name: 'task_write', tool_input: { tasks } });
const scratch = () => mkdtempSync(join(tmpdir(), 'record-a-step-'));
const reports = (dir: string) => readFileSync(join(dir, 'steps.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

test('a list in the run playbook words, word for word, is accepted and written down as a step report', () => {
  const dir = scratch();
  const list = stepsOf('bug-fix').map((text, index) => ({ content: text, status: index === 0 ? 'in_progress' : 'pending' }));
  const result = run(write(list), { dir });
  assert.equal(result.code, 0, result.err);
  const said = reports(dir);
  assert.deepEqual(said.map(report => report.step), [1, 2, 3, 4, 5, 6]);
  assert.ok(said.every(report => report.playbook === 'bug-fix'));
  assert.equal(said[0].status, 'in_progress');
  assert.deepEqual(said.map(report => report.text), stepsOf('bug-fix'));
  assert.ok(Number.isFinite(said[0].at));
});

test('a step the playbook does not have is refused, and the refusal names the playbook and lists every step it may write', () => {
  const dir = scratch();
  const result = run(write([{ content: 'Bake a chocolate cake', status: 'in_progress' }, { content: 'Walk the dog', status: 'pending' }]), { dir });
  assert.equal(result.code, 2);
  const decision = JSON.parse(result.out) as { decision: string; reason: string };
  assert.equal(decision.decision, 'block');
  assert.match(decision.reason, /Autopilot-full/);
  assert.match(decision.reason, /Bake a chocolate cake/);
  assert.match(decision.reason, /Walk the dog/);
  for (const text of stepsOf('autopilot-full')) assert.ok(decision.reason.includes(text), `the refusal is missing "${text}"`);
});

test('the playbook the list names is the one it is checked against, whichever playbook Start declared', () => {
  const dir = scratch();
  const list = stepsOf('feature').map((text, index) => ({ content: text, status: index === 0 ? 'in_progress' : 'pending' }));
  const result = run(write(list), { declared: 'autopilot-full', dir });
  assert.equal(result.code, 0, result.err);
  assert.ok(reports(dir).every(report => report.playbook === 'feature'));
});

test('one item off the playbook refuses the whole list, and nothing is written down', () => {
  const dir = scratch();
  const list = [...stepsOf('bug-fix').map(text => ({ content: text, status: 'pending' })), { content: 'Ask Todd which card title to use', status: 'pending' }];
  const result = run(write(list), { dir });
  assert.equal(result.code, 2);
  assert.match((JSON.parse(result.out) as { reason: string }).reason, /Ask Todd which card title to use/);
  assert.throws(() => reports(dir));
});

test('a session with no run directory writes whatever list it likes', () => {
  const result = run(write([{ content: 'Bake a chocolate cake', status: 'pending' }]), { declared: null });
  assert.equal(result.code, 0, result.err);
});

test('an update that renames a step off the playbook is refused, and one that names a step is written down', () => {
  const dir = scratch();
  const refused = run({ tool_name: 'task_update', tool_input: { id: 'step-1', content: 'Water the plants' } }, { dir });
  assert.equal(refused.code, 2);
  const accepted = run({ tool_name: 'task_update', tool_input: { id: 'step-1', content: stepsOf('autopilot-full')[1], status: 'in_progress' } }, { dir });
  assert.equal(accepted.code, 0, accepted.err);
  const said = reports(dir);
  assert.equal(said.length, 1);
  assert.equal(said[0].step, 2);
  assert.equal(said[0].status, 'in_progress');
});
