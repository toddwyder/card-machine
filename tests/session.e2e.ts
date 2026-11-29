import { describe, test } from '@e2e-dev/web';
import type { Browser, WebApp } from '@e2e-dev/web';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect } from 'e2e';
import type { Screen } from 'e2e';
import { NOW, RUN_FILE, STATE_FILE, prepare, recordSpend } from '../dashboard/tests/flow-fixture.mjs';
import { readPlaybooks } from '../dashboard/lib/run-view.mjs';

// What `/control/api/run-view` answers, as far as these tests read it.
type RunSteps = { index: number; total: number; list: readonly { short: string }[] };
type Run = {
  title: string;
  startedAt: string;
  stage: string;
  step: string;
  steps: RunSteps;
  usage: { tokens: number };
};
type Reading = {
  observedAt: number;
  run: Run | null;
  readyCards: { cards: readonly { card: string }[] };
};
type LiveReading = Reading & { run: Run };

const playbookOf = (playbook: string): { steps: readonly { text: string }[] } => {
  const entry = readPlaybooks().find((candidate: { id: string }) => candidate.id === playbook);
  if (!entry) throw new Error(`no playbook ${playbook}`);
  return entry;
};

const stepCount = (playbook: string): number => playbookOf(playbook).steps.length;

type Task = { id: string; content: string; status: string };

// The session's own to-do list moves the way its next task_write would: a fresh `state.db` is
// written beside the running one and renamed over it, because the app reads the file while the
// test writes. The record stays in place, so the run survives the change.
function recordSteps(playbook: string, statuses: readonly string[]): void {
  const record = JSON.parse(readFileSync(RUN_FILE, 'utf8')) as { threadId: string };
  const list: Task[] = playbookOf(playbook).steps.map((step, index) => ({
    id: `step-${index + 1}`,
    content: step.text,
    status: statuses[index] ?? 'pending',
  }));
  const next = `${STATE_FILE}.next`;
  const db = new DatabaseSync(next);
  try {
    db.exec('CREATE TABLE mastra_thread_state (threadId TEXT, type TEXT, value TEXT, createdAt INTEGER, updatedAt INTEGER, PRIMARY KEY(threadId, type))');
    db.prepare('INSERT INTO mastra_thread_state VALUES (?, ?, ?, ?, ?)').run(record.threadId, 'task', JSON.stringify(list), NOW, NOW);
  } finally {
    db.close();
  }
  renameSync(next, STATE_FILE);
  writeFileSync(
    RUN_FILE,
    `${JSON.stringify({ ...JSON.parse(readFileSync(RUN_FILE, 'utf8')), lastActivityAt: Date.now(), heartbeatAt: Date.now() }, null, 2)}\n`,
  );
}

// The screen is drawn from a session folder that another process writes. These tests move the
// folder the way a session moves while the screen is open, and read what the page does about it:
// no reload, no restart, the same run.

async function openRunView(app: WebApp, screen: Screen): Promise<void> {
  await app.open('/control/');
  await expect(screen.getByRole('banner')).toContainText('Mission control');
}

async function snapshot(browser: Browser): Promise<Reading> {
  return browser.evaluate(async (): Promise<Reading> => {
    const response = await fetch('/control/api/run-view');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as Reading;
  });
}

// The page polls every two seconds, so a reading is waited for rather than slept on.
async function waitForRun(browser: Browser, says: (run: Run) => boolean, { timeout = 15000 }: { timeout?: number } = {}): Promise<LiveReading> {
  const deadline = Date.now() + timeout;
  let last: Reading | null = null;
  while (Date.now() < deadline) {
    last = await snapshot(browser);
    const run = last.run;
    if (run && says(run)) return { ...last, run };
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error(`the run never matched; last read ${JSON.stringify(last?.run ?? last)}`);
}

function spendText(tokens: number): string {
  if (!tokens) return 'no tokens yet';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)} M tokens`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)} k tokens`;
  return `${tokens} tokens`;
}

async function stepRow(browser: Browser, run: Run) {
  const row = browser.locator(`[aria-label="The running card"] ol[aria-label="The run's ${run.steps.total} steps"]`);
  await expect(row.getByRole('listitem')).toHaveCount(run.steps.total);
  const pills = await browser.evaluate((label: string): string[] => {
    const ol = document.querySelector(`ol[aria-label="${label}"]`);
    if (!ol) throw new Error(`no step list named ${label}`);
    return Array.from(ol.querySelectorAll('li'), el => (el as HTMLElement).innerText);
  }, `The run's ${run.steps.total} steps`);
  expect(pills).toEqual(run.steps.list.map(step => step.short));
  const current = browser.locator(
    `[aria-label="The running card"] ol[aria-label="The run's ${run.steps.total} steps"] [aria-current="step"]`,
  );
  await expect(current).toHaveCount(1);
  return row;
}

describe('Mission control session', () => {
  test('follows the session as its to-do list moves through playbooks', async ({ app, screen, browser }) => {
    await browser.setViewport({ width: 1280, height: 720 });
    await prepare({ scene: 'running' });
    await openRunView(app, screen);

    const panel = screen.getByRole('region', { name: 'The running card' });
    let read = await waitForRun(browser, run => run.stage === 'Feature');
    const started = { title: read.run.title, startedAt: read.run.startedAt };
    expect(read.run.stage).toBe('Feature');
    await expect(panel.getByRole('heading', { name: 'Feature' })).toBeVisible();
    await expect(panel.getByText(`step ${read.run.steps.index} of ${read.run.steps.total}`, { exact: true })).toBeVisible();
    await stepRow(browser, read.run);
    await app.screenshot('session-feature');

    // The session finishes the step in hand and takes the next one: same run, marker moved.
    recordSteps('feature', ['completed', 'completed', 'completed', 'in_progress']);
    read = await waitForRun(browser, run => run.steps.index === 4);
    expect({ title: read.run.title, startedAt: read.run.startedAt }).toEqual(started);
    expect(read.run.stage).toBe('Feature');
    await expect(panel.getByText(`step ${read.run.steps.index} of ${read.run.steps.total}`, { exact: true })).toBeVisible();
    await stepRow(browser, read.run);
    await app.screenshot('session-feature-step-4');

    // The session finishes the playbook and opens another one: the stage and the row change.
    recordSteps('opening-a-pr', ['in_progress']);
    read = await waitForRun(browser, run => run.stage === 'Opening a PR');
    expect({ title: read.run.title, startedAt: read.run.startedAt }).toEqual(started);
    expect(read.run.steps.total).toBe(stepCount('opening-a-pr'));
    expect(read.run.steps.index).toBe(1);
    await expect(panel.getByRole('heading', { name: 'Opening a PR' })).toBeVisible();
    await expect(panel.getByText(`step 1 of ${stepCount('opening-a-pr')}`, { exact: true })).toBeVisible();
    await expect(panel.getByText(read.run.step, { exact: true }).first()).toBeVisible();
    await stepRow(browser, read.run);
    await app.screenshot('session-opening-a-pr');

    // The spend climbs with the run, on the same panel.
    recordSpend(120000);
    read = await waitForRun(browser, run => run.usage.tokens === 120000);
    await expect(panel.getByText(new RegExp(spendText(120000)))).toBeVisible();
    expect(read.observedAt).toBe(NOW);
  });

  test('offers no Start while a card runs and offers one on the idle screen', async ({ app, screen, browser }) => {
    await browser.setViewport({ width: 1280, height: 720 });

    await prepare({ scene: 'running' });
    await openRunView(app, screen);
    await waitForRun(browser, run => run.stage === 'Feature');
    await expect(screen.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);

    await prepare({ scene: 'idle' });
    await openRunView(app, screen);
    await expect(screen.getByRole('region', { name: 'The running card' })).toHaveCount(0);
    const idle = await snapshot(browser);
    await expect(screen.getByRole('button', { name: 'Start', exact: true })).toHaveCount(idle.readyCards.cards.length);
    await app.screenshot('session-idle');
  });
});
