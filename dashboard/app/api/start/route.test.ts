import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { POST } from './route.ts';

function startRequest(body: string): Request {
  return new Request('http://127.0.0.1/control/api/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

test('Start refuses a request with no card on it', async () => {
  const response = await POST(startRequest('{}'));
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { error: 'Start needs a card identifier (JUL-438).' });
});

test('Start refuses a card field that is empty', async () => {
  for (const body of ['{"cardId":""}', '{"cardId":"   "}', '{"cards":[]}', '{"cards":["JUL-438",""]}']) {
    const response = await POST(startRequest(body));
    assert.equal(response.status, 400, body);
    assert.deepEqual(await response.json(), { error: 'Start needs a card identifier (JUL-438).' });
  }
});

test('Start says the card machine is not listening when the socket is absent', async () => {
  const previous = process.env.CARD_RUN_SOCKET;
  process.env.CARD_RUN_SOCKET = join(tmpdir(), 'card-machine-absent', 'mastra.sock');
  try {
    const response = await POST(startRequest('{"cardId":"JUL-438"}'));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = (await response.json()) as { error: string };
    assert.ok(body.error.startsWith('Mission control could not reach the card machine: '), body.error);
  } finally {
    if (previous === undefined) delete process.env.CARD_RUN_SOCKET;
    else process.env.CARD_RUN_SOCKET = previous;
  }
});
