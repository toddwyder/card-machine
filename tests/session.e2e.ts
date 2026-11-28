import { describe, test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { NOW, prepare, recordSpend, recordSteps } from '../dashboard/tests/flow-fixture.mjs';
import { readPlaybooks } from '../dashboard/lib/run-view.mjs';

const stepCount = playbook => readPlaybooks().find(entry => entry.id === playbook).steps.length;

// The screen is drawn from a session folder that another process writes. These tests move the
// folder the way a session moves while the screen is open, and read what the page does about it:
// no reload, no restart, the same run.

async function openRunView(app, screen) {
  await app.open('/control/');
  await expect(screen.getByRole('banner')).toContainText('Mission control');
}

async function snapshot(browser) {
  return browser.evaluate(async () => {
    const response = await fetch('/control/api/run-view');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  });
}

// The page polls every two seconds, so a reading is waited for rather than slept on.
async function waitForRun(browser, says, { timeout = 15000 } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await snapshot(browser);
    if (last.run && says(last.run)) return last;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error(`the run never matched; last read ${JSON.stringify(last?.run ?? last)}`);
}

function spendText(tokens) {
  if (!tokens) return 'no tokens yet';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)} M tokens`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)} k tokens`;
  return `${tokens} tokens`;
}

async function stepRow(browser, run) {
  const row = browser.locator(`[aria-label="The running card"] ol[aria-label="The run's ${run.steps.total} steps"]`);
  await expect(row.getByRole('listitem')).toHaveCount(run.steps.total);
  const pills = await browser.evaluate(label => {
    const ol = document.querySelector(`ol[aria-label="${label}"]`);
    return Array.from(ol.querySelectorAll('li'), el => el.innerText);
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
