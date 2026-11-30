import test from 'node:test';
import assert from 'node:assert/strict';
import { disagreementIn, foldRunView, playbookInPlay, playbookName, readPlaybooks, reportsIn, runSteps, stepsOutsideThePlaybook } from './run-view.ts';
import type { Playbook, RunViewSettings, RunViewSnapshot, SessionRecord, StepReport, StepStatus, Task } from './run-view.ts';

const settings: RunViewSettings = { stuckAfterMs: 420000, quotaLowPercent: 20, burningFastTokensPerMinute: 25000 };
const now = Date.parse('2026-11-27T12:00:00Z');

// The steps are read from the skill itself, because that is what the run's report is checked
// against. A fixture that invented its own step text would prove nothing.
const playbooks: Playbook[] = readPlaybooks();
const stepsOf = (playbook: string): string[] => playbooks.find(candidate => candidate.id === playbook)!.steps.map(step => step.text);

// One step report as the run's hook writes it: the playbook, the step's number, the words the run
// wrote, and the moment it wrote them.
const report = (playbook: string, order: number, at: number, status: StepStatus = 'in_progress', text: string = stepsOf(playbook)[order - 1]): StepReport => ({ at, playbook, step: order, text, status });

// A to-do list as a session writes it: a playbook's own steps, in order, with one status each.
const listOf = (playbook: string, statuses: string[], detail: (index: number) => string = () => ''): Task[] => stepsOf(playbook).map((text, index) => ({
  id: `step-${playbook}-${index + 1}`,
  content: `${text}${detail(index)}`,
  status: statuses[index] ?? 'pending',
}));

type SessionOverrides = Partial<SessionRecord>;

const session = (overrides: SessionOverrides = {}) => ({
  card: 'JUL-426',
  title: 'The Run view shows the playbook steps a run reports',
  startedAt: now - 60000,
  endedAt: null,
  status: 'running',
  threadId: 'thread-1',
  tasks: null,
  reports: [],
  actions: [],
  tokens: 0,
  lastActivityAt: now - 1000,
  ...overrides,
});

const fold = (overrides: SessionOverrides = {}): RunViewSnapshot => foldRunView({ session: session(overrides), subscriptions: [], settings, now });

test('every playbook names itself as the stage when the run reports one of its steps', () => {
  assert.ok(playbooks.length >= 20, 'the playbooks were found');
  for (const playbook of playbooks) {
    const steps = runSteps([report(playbook.id, 1, now - 60000)]);
    assert.equal(steps.stage, playbookName(playbook.id), `${playbook.id} names itself`);
    assert.equal(steps.total, playbook.steps.length, `${playbook.id} shows every step it has`);
    assert.equal(steps.index, 1, `${playbook.id} starts on the step it reported`);
    assert.equal(steps.current!.title, playbook.steps[0].text);
    assert.deepEqual(steps.list.map(step => step.playbook), Array(playbook.steps.length).fill(playbook.id));
  }
});

test('the stage is the playbook of the step the run last reported', () => {
  const steps = runSteps([report('feature', 1, now - 30000, 'completed'), report('feature', 2, now - 20000)]);
  assert.equal(steps.stage, 'Feature');
  assert.equal(steps.index, 2);
  assert.equal(steps.total, 8);
  assert.equal(steps.current!.title, stepsOf('feature')[1]);
  assert.equal(steps.list[0].status, 'completed');
  assert.equal(steps.list[1].status, 'in_progress');
  assert.equal(steps.list[7].status, 'pending');
});

test('the run follows its own reports into the next playbook when it starts one', () => {
  const shipped = [
    report('feature', 8, now - 90000, 'completed'),
    report('shipping', 1, now - 60000),
  ];
  const steps = runSteps(shipped);
  assert.equal(steps.stage, 'Shipping');
  assert.equal(steps.index, 1);
  assert.equal(steps.total, 6);
  assert.deepEqual(steps.list.map(step => step.playbook), Array(6).fill('shipping'));
});

test('an action never moves the step: only a report does', () => {
  // The 29 Nov mistake, in one call: a pull request opened while the run's last report was step 1.
  const opened = fold({
    reports: [report('autopilot-full', 1, now - 40 * 60000)],
    actions: [{ at: now - 20 * 60000, kind: 'pull_request', summary: 'PR 45' }],
  }).run!;
  assert.equal(opened.steps.index, 1, 'the screen keeps the step the run reported');
  assert.equal(opened.disagreement!.summary, 'PR 45');
  assert.ok(opened.disagreement!.text.includes('step 1 of 7'), opened.disagreement!.text);
  assert.ok(opened.disagreement!.text.includes('not a report of opening one'), opened.disagreement!.text);
});

test('a step left in hand earlier does not outrank the later word that finished it', () => {
  // The end of the recorded 29 Nov run: the first list said step 1 was in hand, and the last word
  // said steps 1 to 4 were done and step 5 was in hand. The screen must show step 5, not step 1.
  const steps = runSteps([
    report('autopilot-full', 1, now - 86 * 60000),
    report('autopilot-full', 1, now, 'completed'),
    report('autopilot-full', 2, now, 'completed'),
    report('autopilot-full', 3, now, 'completed'),
    report('autopilot-full', 4, now, 'completed'),
    report('autopilot-full', 5, now),
  ]);
  assert.equal(steps.index, 5);
  assert.equal(steps.list[0].status, 'completed');
  assert.equal(steps.list[4].status, 'in_progress');
  assert.equal(steps.since, now, 'the clock runs from the word that put the run on step 5');
});

test('a last word that finishes the list leaves no earlier line in hand', () => {
  // The same mistake, with nothing in hand at the end: the newest block says steps 1 and 2 are done
  // and names no further step. An earlier line left on step 1 is history, not the step in hand.
  const steps = runSteps([
    report('feature', 1, now - 30 * 60000),
    report('feature', 1, now, 'completed'),
    report('feature', 2, now, 'completed'),
  ]);
  assert.equal(steps.index, 2);
  assert.equal(steps.list[0].status, 'completed');
  assert.equal(steps.list[1].status, 'completed');
  assert.equal(steps.since, now);
});

test('time on the step measures from the first report at that step', () => {
  const steps = runSteps([
    report('feature', 1, now - 300000, 'completed'),
    report('feature', 2, now - 180000),
    report('feature', 2, now - 60000, 'in_progress'),
  ]);
  assert.equal(steps.index, 2);
  assert.equal(steps.since, now - 180000, 'saying "still on step 2" does not restart the clock');
});

test('the run shows the step it is on, with the time on it and its last action\'s age', () => {
  const run = fold({
    startedAt: now - 3600000,
    reports: [report('bug-fix', 1, now - 300000, 'completed'), report('bug-fix', 2, now - 180000)],
    actions: [{ at: now - 120000, kind: 'command', summary: 'npm test' }],
  }).run!;
  assert.equal(run.stage, 'Bug fix');
  assert.equal(run.steps.index, 2);
  assert.equal(run.onStepMs, 180000);
  assert.deepEqual(run.lastAction, { summary: 'npm test', at: now - 120000, ageMs: 120000 });
  assert.equal(run.disagreement, null);
});

test('an item the session wrote in its own words is not a step on the screen', () => {
  // A to-do item is a report about a step, not a step of its own. The session's work item is its
  // own business; the screen draws the playbook's steps and nothing else.
  const tasks = listOf('feature', []);
  tasks.splice(2, 0, { id: 'step-own', content: 'Ask Todd which card title to use', status: 'pending' });
  assert.deepEqual(stepsOutsideThePlaybook(tasks, 'feature'), ['Ask Todd which card title to use']);
  assert.equal(playbookInPlay(tasks), 'feature');
});

test('a step is named in the step\'s own words, with the run\'s note after them', () => {
  const named = { id: 'a', content: `${stepsOf('bug-fix')[1]} Its own note`, status: 'in_progress' };
  const said = reportsIn([named]).reports.filter(report => report.playbook === 'bug-fix');
  assert.deepEqual(said.map(report => report.stepIndex), [1]);
  assert.deepEqual(reportsIn([named]).loose, []);
});

test('an item that borrows a step\'s words is not a report about that step', () => {
  // The first verifier's finding: "Walk the dog and verify on the same surface" carries all three
  // words of bug-fix's fourth step's first sentence, and it says nothing about that step.
  const borrowed = { id: 'b', content: 'Walk the dog and verify on the same surface', status: 'completed' };
  assert.deepEqual(reportsIn([borrowed]).reports, []);
  assert.deepEqual(reportsIn([borrowed]).loose, [borrowed.content]);
  assert.equal(playbookInPlay([borrowed]), null);
  assert.deepEqual(stepsOutsideThePlaybook([borrowed], 'bug-fix'), [borrowed.content]);
});

test('a list no playbook writes reports nothing, so no playbook carries the stage', () => {
  const borrowed = [
    { id: 'a', content: 'Bake a chocolate cake', status: 'pending' },
    { id: 'b', content: 'Walk the dog', status: 'in_progress' },
  ];
  assert.equal(playbookInPlay(borrowed), null);
  assert.deepEqual(runSteps([]).list, []);
  assert.equal(runSteps(undefined).total, 0);
  assert.equal(runSteps([]).stage, '');
});

test('the playbook Start declared carries the stage until the run reports', () => {
  const steps = runSteps([], playbooks, 'autopilot-full');
  assert.equal(steps.stage, 'Autopilot-full');
  assert.equal(steps.total, stepsOf('autopilot-full').length);
  assert.equal(steps.index, null, 'no step is current before the run reports one');
  assert.deepEqual(steps.list.map(step => step.status), Array(steps.total).fill('pending'));
  assert.equal(steps.current, null);

  const run = fold({ playbook: 'autopilot-full' }).run!;
  assert.equal(run.stage, 'Autopilot-full');
  assert.equal(run.step, null);
  assert.equal(run.steps.total, stepsOf('autopilot-full').length);
});

test('a report the playbook does not have is not on the screen', () => {
  // The hook refuses such a report when it is made; the model refuses to draw one that slipped in.
  const outside = runSteps([report('bug-fix', 12, now, 'in_progress', 'Its own work item')]);
  assert.equal(outside.stage, '');
  assert.deepEqual(outside.list, []);
});

test('a pull request that the reported step cannot account for is a disagreement, not a stop', () => {
  const snapshot = fold({
    reports: [report('bug-fix', 1, now - 40 * 60000, 'completed'), report('bug-fix', 2, now - 30 * 60000)],
    actions: [{ at: now - 20 * 60000, kind: 'pull_request', summary: 'PR 45' }],
  });
  assert.equal(snapshot.run!.status, 'running', 'the run carries on');
  const warned = snapshot.warnings.find(warning => warning.kind === 'disagree')!;
  assert.equal(warned.title, 'Actions disagree with the step');
  assert.ok(warned.text.includes('step 2 of 6'), warned.text);
  // The sentence names the step in hand and the step that opens a pull request, not the raw command.
  assert.ok(warned.text.includes('Binary-search the cause'), warned.text);
  assert.ok(warned.text.includes('Run Opening a PR'), warned.text);
});

test('a playbook of standing rules cannot account for a pull request at any step', () => {
  const mismatch = disagreementIn({
    reports: [report('autopilot-full', 7, now - 40000)],
    actions: [{ at: now - 20000, kind: 'pull_request', summary: 'PR 46' }],
  });
  assert.ok(mismatch, 'a standing rule is not progress towards a pull request');
  // The sentence names the step the run reported and says what is true of it, because a claim about
  // the whole playbook would be refutable: a standing rule can mention pull requests without being
  // the step that opens one.
  assert.ok(mismatch!.text.includes('step 7 of 7'), mismatch!.text);
  assert.ok(mismatch!.text.includes('not a report of opening one'), mismatch!.text);
});

test('a pull request the reported step does account for is no disagreement', () => {
  const reports = [report('bug-fix', 5, now - 60000, 'completed'), report('bug-fix', 6, now - 30000)];
  assert.equal(disagreementIn({ reports, actions: [{ at: now - 10000, kind: 'pull_request', summary: 'PR 47' }] }), null);
  // No action, no disagreement.
  assert.equal(disagreementIn({ reports }), null);
});

test('only a live session is drawn as a run', () => {
  const run = fold({ reports: [report('feature', 1, now - 60000)] }).run!;
  assert.equal(run.status, 'running');
  assert.equal(run.card, 'JUL-426');
  assert.equal(run.runningMs, 60000);
  assert.equal(run.stage, 'Feature');
  assert.ok(stepsOf('feature')[0].startsWith(run.step!), 'the step on screen names the step in hand');
  assert.equal(run.steps.total, 8);
  assert.equal(run.usage.dollarsEstimate, null);
});

test('an ended session leaves the quiet screen with its result', () => {
  for (const [status, expected] of [['finished', 'finished'], ['stopped', 'stopped'], ['unknown', 'ended_unknown']]) {
    const snapshot = fold({ status, endedAt: now - 1000, reports: [report('feature', 1, now - 60000, 'completed')] });
    assert.equal(snapshot.run, null);
    assert.equal(snapshot.lastResult!.status, expected);
    assert.equal(snapshot.lastResult!.at, now - 1000);
  }
  assert.equal(foldRunView({ session: null, subscriptions: [], settings, now }).lastResult, null);
});

test('a session that has gone quiet is stuck, and a stopped one says where it stopped', () => {
  const reports = [report('feature', 5, now - 8 * 60000)];
  const quiet = fold({ lastActivityAt: now - 8 * 60000, reports });
  assert.equal(quiet.run!.status, 'stuck');
  const stuck = quiet.warnings.find(x => x.kind === 'stuck')!;
  assert.equal(stuck.title, 'Possibly stuck');
  assert.equal(stuck.text, 'Nothing has happened in the run for 8 minutes.');

  const stopped = fold({ status: 'stopped', endedAt: now - 1000, reports });
  const text = stopped.warnings.find(x => x.kind === 'stopped')!.text;
  assert.ok(text.startsWith('The run stopped at “'), text);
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
