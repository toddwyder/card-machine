import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

// This suite runs on every pull request, so it calls no model. It drives the page
// mission control serves: one card and one Start. It never presses Start, because a press starts a
// run on the box; the Run view lands with the run record.
test('mission control opens with one way in: a card and Start', async ({ app, screen }) => {
  await app.open('/control/');
  await expect(screen.getByRole('heading', { name: 'Mission control' })).toBeVisible();
  await expect(screen.getByRole('textbox', { name: 'Card' })).toBeVisible();
  await expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled();
});
