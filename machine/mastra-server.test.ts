import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { ProxyTokens } from './proxy-tokens.ts';
import { createProxyServer, upstreamPath } from './mastra-server.ts';

const PLAN_KEY = 'plan-key-never-handed-out';

// Nothing answers here. A request that gets as far as forwarding has already proved its token was
// accepted, so this file tests the refusals and the path map, and the live proof covers a real
// model reply (`evidence/server-setup/proxy-proof.sh`).
const NOBODY_HOME = 'http://127.0.0.1:1/v1';

async function loopbackProxy(tokens: ProxyTokens, handToken: string | null = null): Promise<{ server: ReturnType<typeof createProxyServer>; base: string }> {
  const server = createProxyServer({ key: PLAN_KEY, upstream: NOBODY_HOME, tokens, handToken });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { server, base: `http://127.0.0.1:${address.port}` };
}

test('upstreamPath maps /v1/... and refuses anything else', () => {
  assert.equal(upstreamPath('/v1/chat/completions'), '/chat/completions');
  assert.equal(upstreamPath('/v1/models?limit=1'), '/models?limit=1');
  assert.equal(upstreamPath('/v1/'), null);
  assert.equal(upstreamPath('/health'), null);
  assert.equal(upstreamPath('/v1/../admin'), null);
  assert.equal(upstreamPath('/v1/chat/../../admin'), null);
});

test('a request with no token is refused, and the refusal carries no key', async (t) => {
  const proxy = await loopbackProxy(new ProxyTokens());
  t.after(() => proxy.server.close());

  const response = await fetch(`${proxy.base}/v1/chat/completions`, { method: 'POST', body: '{}' });
  assert.equal(response.status, 401);
  const text = await response.text();
  assert.ok(text.includes('needs a unit token'));
  assert.ok(!text.includes(PLAN_KEY));
});

test('a token the proxy never minted is refused', async (t) => {
  const proxy = await loopbackProxy(new ProxyTokens());
  t.after(() => proxy.server.close());

  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    headers: { authorization: 'Bearer card-0000' },
    method: 'POST',
    body: '{}',
  });
  assert.equal(response.status, 401);
});

test('a revoked token is refused', async (t) => {
  const tokens = new ProxyTokens();
  const proxy = await loopbackProxy(tokens);
  t.after(() => proxy.server.close());

  const minted = tokens.mint('card-run-1-verifier');
  tokens.revokeUnit('card-run-1-verifier');
  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    headers: { authorization: `Bearer ${minted.token}` },
    method: 'POST',
    body: '{}',
  });
  assert.equal(response.status, 401);
});

test('a live token gets all the way to forwarding, and the failure says nothing about the key', async (t) => {
  const tokens = new ProxyTokens();
  const proxy = await loopbackProxy(tokens);
  t.after(() => proxy.server.close());

  const minted = tokens.mint('card-run-1-owner-1');
  const response = await fetch(`${proxy.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'any/model', messages: [] }),
  });
  assert.equal(response.status, 502);
  assert.ok(!(await response.text()).includes(PLAN_KEY));
});

test('the operator’s own token is accepted and outlives the proxy process', async (t) => {
  const proxy = await loopbackProxy(new ProxyTokens(), 'card-hand-1234');
  t.after(() => proxy.server.close());

  const response = await fetch(`${proxy.base}/v1/models`, { headers: { authorization: 'Bearer card-hand-1234' } });
  assert.notEqual(response.status, 401);
  assert.equal(response.status, 502);
});

test('a live token cannot reach a path that is not a model call', async (t) => {
  const tokens = new ProxyTokens();
  const proxy = await loopbackProxy(tokens);
  t.after(() => proxy.server.close());

  const minted = tokens.mint('card-run-1-root');
  const response = await fetch(`${proxy.base}/admin`, { headers: { authorization: `Bearer ${minted.token}` } });
  assert.equal(response.status, 404);
});
