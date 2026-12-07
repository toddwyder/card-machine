import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { POST } from './route.ts';

function answerRequest(body: string): Request {
  return new Request('http://127.0.0.1/control/api/approve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

test('an answer needs the run and its token', async () => {
  for (const body of ['{}', '{"run":"20261207-2051-jul-438"}', '{"token":"abc"}', '{"run":"r","token":""}']) {
    const response = await POST(answerRequest(body));
    assert.equal(response.status, 400, body);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const said = (await response.json()) as { error: string };
    assert.ok(said.error.length > 0, body);
  }
});

test('an answer is approve or reject and nothing else', async () => {
  const response = await POST(answerRequest('{"run":"20261207-2051-jul-438","token":"abc","decision":"maybe"}'));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'An answer is approve or reject.' });
});

test('the answer is refused when the card machine is not listening', async () => {
  const previous = process.env.CARD_RUN_SOCKET;
  process.env.CARD_RUN_SOCKET = join(tmpdir(), 'card-machine-absent', 'mastra.sock');
  try {
    const response = await POST(answerRequest('{"run":"20261207-2051-jul-438","token":"abc","decision":"approve"}'));
    assert.equal(response.status, 503);
    const body = (await response.json()) as { error: string };
    assert.ok(body.error.startsWith('Mission control could not reach the card machine: '), body.error);
  } finally {
    if (previous === undefined) delete process.env.CARD_RUN_SOCKET;
    else process.env.CARD_RUN_SOCKET = previous;
  }
});
