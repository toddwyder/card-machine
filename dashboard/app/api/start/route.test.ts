import assert from 'node:assert/strict';
import { test } from 'node:test';
import { POST } from './route.ts';

test('Start refuses every request while cards are stopped', async () => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await POST();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { error: 'Cards are stopped for the rebuild.' });
  }
});
