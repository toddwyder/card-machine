import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

// This suite runs on every pull request, so it calls no model. It drives the page
// mission control serves while the cards are stopped, which is the whole of it
// today; the Run view lands with the run record.
test('a stopped mission control opens and offers no way to start a card', async ({ app, screen }) => {
  await app.open('/control/');
  await expect(screen.getByRole('heading', { name: 'Mission control' })).toBeVisible();
  await expect(screen.getByRole('status')).toHaveText('Cards are stopped for the rebuild.');
  await expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled();
});
