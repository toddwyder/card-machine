import test from 'node:test';
import assert from 'node:assert/strict';
import { foldRunView, playbookName, readPlaybooks, reportsIn, runSteps, stepsOutsideThePlaybook } from './run-view.ts';
import type { Playbook, RunViewSettings, RunViewSnapshot, SessionRecord, Task } from './run-view.ts';

const settings: RunViewSettings = { stuckAfterMs: 420000, quotaLowPercent: 20, burningFastTokensPerMinute: 25000 };
const now = Date.parse('2026-11-27T12:00:00Z');

// The steps are read from the skill itself, because that is what the screen compares a session's
// to-do list against. A fixture that invented its own step text would prove nothing.
const playbooks: Playbook[] = readPlaybooks();
const stepsOf = (playbook: string): string[] => playbooks.find(candidate => candidate.id === playbook)!.steps.map(step => step.text);

// A to-do list as a session writes it: a playbook's own steps, in order, with one status each.
// The ids say nothing a playbook can be read from: what a session calls its own steps is not
// something the screen can lean on.
const listOf = (playbook: string, statuses: string[], detail: (index: number) => string = () => ''): Task[] => stepsOf(playbook).map((text, index) => ({
  id: `step-${playbook}-${index + 1}`,
  content: `${text}${detail(index)}`,
  status: statuses[index] ?? 'pending',
}));

// One item, on one step of a playbook: `step('feature', 2, 'in_progress')`.
const step = (playbook: string, order: number, status: string, content: string = stepsOf(playbook)[order - 1]): Task => ({ id: `step-${playbook}-${order}`, content, status });

type SessionOverrides = Partial<SessionRecord>;

const session = (overrides: SessionOverrides = {}) => ({
  card: 'JUL-419',
  title: 'Todd presses Start on a card',
  startedAt: now - 60000,
  endedAt: null,
  status: 'running',
  threadId: 'thread-1',
  tasks: null,
  tokens: 0,
  lastActivityAt: now - 1000,
  ...overrides,
});

const fold = (overrides: SessionOverrides = {}): RunViewSnapshot => foldRunView({ session: session(overrides), subscriptions: [], settings, now });

test('every playbook names itself as the stage when its own steps are on the list', () => {
  assert.ok(playbooks.length >= 20, 'the playbooks were found');
  for (const playbook of playbooks) {
    const steps = runSteps(listOf(playbook.id, ['in_progress']));
    assert.equal(steps.stage, playbookName(playbook.id), `${playbook.id} names itself`);
    assert.equal(steps.total, playbook.steps.length, `${playbook.id} shows every step it has`);
    assert.equal(steps.index, 1, `${playbook.id} starts on its first step`);
    assert.equal(steps.current!.title, playbook.steps[0].text);
  }
});

test('the stage is the playbook of the step the run is on', () => {
  const tasks = listOf('feature', []);
  tasks[0].status = 'completed';
  tasks[1].status = 'in_progress';
  const steps = runSteps(tasks);
  assert.equal(steps.stage, 'Feature');
  assert.equal(steps.index, 2);
  assert.equal(steps.total, 8);
  assert.equal(steps.current!.title, stepsOf('feature')[1]);
});

test('a session that writes its own detail after a step still lands on that step', () => {
  // The real list from JUL-419: each item is the step's name, then the session's own detail.
  const tasks = listOf('feature', Array(8).fill('pending'), index => `: the session's own detail for step ${index + 1}`);
  tasks[4].status = 'in_progress';
  const steps = runSteps(tasks);
  assert.equal(steps.stage, 'Feature');
  assert.equal(steps.total, 8);
  assert.equal(steps.index, 5);
  // The step on screen is the playbook's step, not the sentence the session wrote about it.
  assert.equal(steps.current!.title, stepsOf('feature')[4]);
});

test('the run follows the session into the playbook it appended after its own', () => {
  const shipped = [...listOf('feature', Array(8).fill('completed')), ...listOf('shipping', ['in_progress'])];
  const steps = runSteps(shipped);
  assert.equal(steps.stage, 'Shipping');
  assert.equal(steps.index, 1);
  assert.equal(steps.total, 6);
  assert.deepEqual(steps.list.map(step => step.playbook), Array(6).fill('shipping'));
});

test('an in-progress step in an earlier playbook wins', () => {
  const tasks = [...listOf('feature', []), ...listOf('shipping', [])];
  tasks[0].status = 'completed';
  tasks[1].status = 'in_progress';
  const steps = runSteps(tasks);
  assert.equal(steps.stage, 'Feature');
  assert.equal(steps.total, 8);
  assert.equal(steps.index, 2);
});

test('an item the session wrote in its own words is not a step on the screen', () => {
  // A to-do item is a report about a step, not a step of its own. The session's work item is its
  // own business; the screen draws the playbook's steps and nothing else.
  const tasks = listOf('feature', []);
  tasks.splice(2, 0, { id: 'step-own', content: 'Ask Todd which card title to use', status: 'pending' });
  const steps = runSteps(tasks);
  assert.equal(steps.stage, 'Feature');
  assert.equal(steps.total, 8);
  assert.deepEqual(steps.list.map(entry => entry.title), stepsOf('feature'));
  assert.deepEqual(stepsOutsideThePlaybook(tasks, 'feature'), ['Ask Todd which card title to use']);
});

test('a finished list reads its last step, and a list no playbook writes reads nothing', () => {
  const done = listOf('babysit', Array(6).fill('completed'));
  const steps = runSteps(done);
  assert.equal(steps.index, 6);
  assert.equal(steps.stage, 'Babysit');
  assert.equal(runSteps([]).stage, '');
  assert.equal(runSteps(null).total, 0);
  // One word is not enough to say which playbook an item is about, even when a playbook uses it.
  assert.deepEqual(runSteps([{ id: 'card-branch', content: 'Branch', status: 'pending' }]).list, []);
});

test('a declared playbook names the stage and its own steps before the session writes any', () => {
  // Start records the playbook it began, so the screen has a stage from the first frame rather
  // than waiting for the session to write a to-do item the playbooks can be read from.
  const declared = runSteps([], playbooks, 'autopilot-full');
  assert.equal(declared.stage, 'Autopilot-full');
  assert.equal(declared.total, stepsOf('autopilot-full').length);
  assert.equal(declared.index, 1);
  assert.equal(declared.current!.title, stepsOf('autopilot-full')[0]);
  assert.deepEqual(declared.list.map(entry => entry.status), Array(declared.total).fill('pending'));

  const run = fold({ playbook: 'autopilot-full' }).run!;
  assert.equal(run.stage, 'Autopilot-full');
  assert.equal(run.steps.index, 1);
  assert.equal(run.steps.total, stepsOf('autopilot-full').length);
});

test('a declared playbook draws only its own steps, never the words the session wrote', () => {
  // Autopilot-full carries the card. Another playbook's steps, or a session's own work items, are
  // not steps of the declared playbook, so the screen keeps Autopilot-full's steps.
  const tasks = listOf('feature', []);
  tasks[2].status = 'in_progress';
  const steps = runSteps(tasks, playbooks, 'autopilot-full');
  assert.equal(steps.stage, 'Autopilot-full');
  assert.equal(steps.total, stepsOf('autopilot-full').length);
  assert.deepEqual(steps.list.map(entry => entry.title), stepsOf('autopilot-full'));
  assert.equal(steps.index, 1);
  assert.deepEqual(stepsOutsideThePlaybook(tasks, 'autopilot-full'), tasks.map(task => task.content));
});

test('an item that borrows a step\'s words is not a report about that step', () => {
  // The first verifier's finding: "Walk the dog and verify on the same surface" carries all three
  // words of bug-fix's fourth step's first sentence, and it says nothing about that step. It must
  // not colour the step's status, and it must not count as inside the playbook.
  const borrowed = { id: 'b', content: 'Walk the dog and verify on the same surface', status: 'completed' };
  const steps = runSteps([borrowed], playbooks, 'bug-fix');
  assert.equal(steps.stage, 'Bug fix');
  assert.equal(steps.list.filter(entry => entry.status === 'completed').length, 0);
  assert.deepEqual(reportsIn([borrowed]).reports, []);
  assert.deepEqual(stepsOutsideThePlaybook([borrowed], 'bug-fix'), [borrowed.content]);
});

test('the steps a session never reported are not steps, even in a declared playbook', () => {
  // JUL-426's bug, in one call: a session copied Autopilot-full's steps, then replaced them with
  // work of its own. The screen showed those borrowed words as Autopilot-full's steps, 2 of 2.
  const borrowed = [
    { id: 'a', content: 'Bake a chocolate cake', status: 'pending' },
    { id: 'b', content: 'Walk the dog', status: 'in_progress' },
  ];
  const steps = runSteps(borrowed, playbooks, 'autopilot-full');
  assert.equal(steps.stage, 'Autopilot-full');
  assert.equal(steps.index, 1);
  assert.equal(steps.total, stepsOf('autopilot-full').length);
  assert.deepEqual(steps.list.map(entry => entry.status), Array(steps.total).fill('pending'));
  assert.deepEqual(reportsIn(borrowed).loose, ['Bake a chocolate cake', 'Walk the dog']);
});

test('only a live session is drawn as a run', () => {
  const run = fold({ tasks: listOf('feature', ['in_progress']) }).run!;
  assert.equal(run.status, 'running');
  assert.equal(run.card, 'JUL-419');
  assert.equal(run.runningMs, 60000);
  assert.equal(run.stage, 'Feature');
  assert.ok(stepsOf('feature')[0].startsWith(run.step!), 'the step on screen names the step in hand');
  assert.equal(run.steps.total, 8);
  assert.equal(run.usage.dollarsEstimate, null);
});

test('an ended session leaves the quiet screen with its result', () => {
  for (const [status, expected] of [['finished', 'finished'], ['stopped', 'stopped'], ['unknown', 'ended_unknown']]) {
    const snapshot = fold({ status, endedAt: now - 1000, tasks: [step('feature', 1, 'completed')] });
    assert.equal(snapshot.run, null);
    assert.equal(snapshot.lastResult!.status, expected);
    assert.equal(snapshot.lastResult!.at, now - 1000);
  }
  assert.equal(foldRunView({ session: null, subscriptions: [], settings, now }).lastResult, null);
});

test('a session that has gone quiet is stuck, and a stopped one says where it stopped', () => {
  const tasks = listOf('feature', []);
  tasks[4].status = 'in_progress';
  const quiet = fold({ lastActivityAt: now - 8 * 60000, tasks });
  assert.equal(quiet.run!.status, 'stuck');
  assert.equal(quiet.warnings.find(x => x.kind === 'stuck')!.text, 'Nothing has happened in the run for 8 minutes.');

  const stopped = fold({ status: 'stopped', endedAt: now - 1000, tasks });
  const text = stopped.warnings.find(x => x.kind === 'stopped')!.text;
  assert.ok(text.startsWith('The run stopped at “Verify on the matching surface'), text);
  // A run that stopped says which check failed, in the words of the check, not the step it sat on.
  const failed = fold({
    status: 'stopped',
    endedAt: now - 1000,
    playbook: 'autopilot-full',
    failure: { check: 'Swarm-verify: the verifiers re-ran the gates' },
  }).warnings.find(x => x.kind === 'stopped')!.text;
  assert.equal(failed, 'The run stopped at “Swarm-verify: the verifiers re-ran the gates”.');
  const explained = fold({
    status: 'stopped',
    endedAt: now - 1000,
    failure: { check: 'Start the card session', detail: 'Error: Cannot find module' },
  }).warnings.find(x => x.kind === 'stopped')!.text;
  assert.equal(explained, 'The run stopped at “Start the card session”. Error: Cannot find module');
  assert.deepEqual(fold({ status: 'unknown', endedAt: now }).warnings.map(x => x.kind), ['ended_unknown']);
});

test('a run that ended without a record says the reason read from its journal', () => {
  const warned = fold({
    status: 'unknown',
    endedAt: now,
    failure: { check: 'Start the card session', detail: 'Error: Cannot find module \'/home/ubuntu/card-machine/machine/card-run.mjs\'' },
  }).warnings.find(x => x.kind === 'ended_unknown')!;
  assert.equal(
    warned.text,
    'The run ended without saying whether it finished or stopped. Error: Cannot find module \'/home/ubuntu/card-machine/machine/card-run.mjs\'',
    'the reason a process died has to reach the screen, not only a note that something ended',
  );
  // Without a reason the warning keeps its plain wording, rather than trailing a space.
  assert.equal(
    fold({ status: 'unknown', endedAt: now }).warnings.find(x => x.kind === 'ended_unknown')!.text,
    'The run ended without saying whether it finished or stopped.',
  );
});

test('a run that spends faster than the limit is a burning warning, naming the rate', () => {
  // 300,000 tokens in ten minutes is 30,000 a minute.
  const burning = fold({ startedAt: now - 10 * 60000, tokens: 300000 }).warnings;
  assert.equal(burning.find(x => x.kind === 'burning_fast')!.text, 'The run is using 30,000 tokens a minute.');
  assert.equal(fold({ startedAt: now - 10 * 60000, tokens: 200000 }).warnings.length, 0);
});

test('a run a minute old is measured against the minute it has had', () => {
  // 10,000 tokens in twenty seconds would read as 30,000 a minute without the floor.
  const warnings = fold({ startedAt: now - 20000, tokens: 10000 }).warnings;
  assert.equal(warnings.length, 0);
});

test('a subscription under the limit names itself and its window', () => {
  const subscriptions = [{
    id: 'claude', name: 'Claude', status: 'fresh', readAt: now,
    windows: [{ window: 'weekly', percentLeft: 12, resetsAt: now + 86400000 }],
  }];
  const snapshot = foldRunView({ session: null, subscriptions, settings, now });
  assert.deepEqual(snapshot.warnings.map(x => x.kind), ['quota_low']);
  assert.equal(snapshot.warnings[0].text, 'Claude: 12% of this week left.');
  assert.equal(snapshot.subscriptions[0].windows![0].low, true);
});

test('a reading that failed says so in one of the four short reasons', () => {
  const subscriptions = [{ id: 'chatgpt', name: 'ChatGPT', status: 'unknown', reason: 'sign-in expired' }];
  const [reading] = foldRunView({ session: null, subscriptions, settings, now }).subscriptions;
  assert.equal(reading.status, 'unknown');
  assert.equal(reading.reason, 'sign-in expired');
  const hostile = [{ id: 'chatgpt', name: 'ChatGPT', status: 'unknown', reason: '<script>alert(1)</script>' }];
  assert.equal(foldRunView({ session: null, subscriptions: hostile, settings, now }).subscriptions[0].reason, 'reading failed');
});

test('a playbook name reads as a person writes it', () => {
  assert.equal(playbookName('feature'), 'Feature');
  assert.equal(playbookName('bug-fix'), 'Bug fix');
  assert.equal(playbookName('opening-a-pr'), 'Opening a PR');
  assert.equal(playbookName('babysit'), 'Babysit');
  assert.equal(playbookName(''), '');
});
