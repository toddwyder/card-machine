import { strict as assert } from 'node:assert';
import { connect, createServer as createTarget } from 'node:net';
import { test } from 'node:test';
import {
  FORWARD_PORTS,
  isAllowedSource,
  normalizeAddress,
  parseTarget,
  readRelayOptions,
  startRelay,
} from './relay.ts';

// A test cannot listen on 443 or 80, so the tunnel checks name their own port. Nothing on the
// command line can do this: readRelayOptions never sets forwardPorts.
const TEST_TUNNEL_PORT = 9443;
const CLOSED_PORT = 9444;

function closeTarget(server: ReturnType<typeof createTarget>): Promise<void> {
  return new Promise(done => server.close(() => done()));
}

function exchange(port: number, line: string, until?: string): Promise<string> {
  return new Promise((done, fail) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(`${line}\r\n\r\n`));
    let seen = '';
    socket.on('data', chunk => {
      const text = String(chunk);
      seen += text;
      if (until && seen.includes(until)) socket.end();
    });
    socket.on('close', () => done(seen));
    socket.on('error', error => fail(error));
  });
}

test('a tunnel may only be opened to the ports a seat uses', () => {
  assert.deepEqual([...FORWARD_PORTS].sort((a, b) => a - b), [80, 443]);
  assert.deepEqual(parseTarget('example.com:443'), { host: 'example.com', port: 443 });
  assert.deepEqual(parseTarget('example.com:80'), { host: 'example.com', port: 80 });
  assert.deepEqual(parseTarget('[2001:db8::1]:443'), { host: '2001:db8::1', port: 443 });
  for (const refused of ['example.com:22', 'example.com:8443', 'example.com:443/path', 'user@example.com:443', 'example.com', ':443', 'example.com:', 'example.com:port', 'example.com:99999']) {
    assert.equal(parseTarget(refused), null, `${refused} is not a tunnel a seat may open`);
  }
});

test('the relay answers one machine and no other', () => {
  assert.equal(normalizeAddress('::ffff:100.119.112.9'), '100.119.112.9');
  assert.equal(normalizeAddress('[2001:db8::1]'), '2001:db8::1');
  assert.equal(normalizeAddress(' 100.119.112.9 '), '100.119.112.9');
  assert.equal(isAllowedSource('100.119.112.9', ['100.119.112.9']), true);
  assert.equal(isAllowedSource('::ffff:100.119.112.9', ['100.119.112.9']), true);
  assert.equal(isAllowedSource('100.99.124.34', ['100.119.112.9']), false);
  assert.equal(isAllowedSource(undefined, ['100.119.112.9']), false);
  assert.equal(isAllowedSource('100.119.112.9', []), false);
});

test('the relay refuses to start without a caller it answers and an address it listens on', () => {
  const one = (options: string[], part: string) =>
    assert.throws(() => readRelayOptions(options), (error: unknown) => String(error).includes(part));
  one(['--allow', '100.119.112.9'], 'address to listen on');
  one(['--listen', '100.99.124.34'], 'at least one allowed caller');
  one(['--listen', '100.99.124.34', '--allow', '100.119.112.9', '--port', 'nope'], 'not a port');
  one(['--listen', '100.99.124.34', '--allow', '100.119.112.9', '--nonsense', '1'], 'unknown argument');
  const options = readRelayOptions(['--listen', '100.99.124.34', '--allow', '100.119.112.9', '--allow', '100.99.124.34']);
  assert.equal(options.listen, '100.99.124.34');
  assert.equal(options.port, 4580);
  assert.deepEqual(options.allow, ['100.119.112.9', '100.99.124.34']);
  assert.equal(options.timeoutMs, 10_000);
  assert.equal(options.forwardPorts, undefined, 'no flag widens the ports a tunnel may be opened to');
});

test('health is answered here, and the address comes from the far end of the tunnel', async () => {
  const asked: string[] = [];
  const relay = await startRelay(
    { listen: '127.0.0.1', port: 0, allow: ['127.0.0.1'], addressUrl: 'https://address.invalid/ip', timeoutMs: 2_000 },
    (async (input: string) => {
      asked.push(String(input));
      return new Response(JSON.stringify({ ip: '203.0.113.7' }), { status: 200 });
    }) as typeof fetch,
  );
  try {
    const health = await fetch(`${relay.url}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const address = await fetch(`${relay.url}/address`);
    assert.equal(address.status, 200);
    assert.deepEqual(await address.json(), { address: '203.0.113.7' });
    assert.deepEqual(asked, ['https://address.invalid/ip']);

    const missing = await fetch(`${relay.url}/nothing-here`);
    assert.equal(missing.status, 404);

    const posted = await fetch(`${relay.url}/health`, { method: 'POST' });
    assert.equal(posted.status, 405);
  } finally {
    await relay.close();
  }
});

test('an address the far end will not name is reported, not invented', async () => {
  const relay = await startRelay(
    { listen: '127.0.0.1', port: 0, allow: ['127.0.0.1'], addressUrl: 'https://address.invalid/ip', timeoutMs: 2_000 },
    (async () => new Response('not json at all', { status: 200 })) as typeof fetch,
  );
  try {
    const answer = await fetch(`${relay.url}/address`);
    assert.equal(answer.status, 502);
    const body = (await answer.json()) as { error: string };
    assert.ok(body.error.length > 0);
  } finally {
    await relay.close();
  }
});

test('a tunnel is opened for an allowed caller and refused for a port a seat never uses', async () => {
  const target = createTarget(socket => socket.end('hello from the far side'));
  await new Promise<void>(done => target.listen(TEST_TUNNEL_PORT, '127.0.0.1', () => done()));
  const relay = await startRelay({
    listen: '127.0.0.1',
    port: 0,
    allow: ['127.0.0.1'],
    addressUrl: 'https://address.invalid/ip',
    timeoutMs: 2_000,
    forwardPorts: [TEST_TUNNEL_PORT],
  });
  try {
    const opened = await exchange(relay.port, `CONNECT 127.0.0.1:${TEST_TUNNEL_PORT} HTTP/1.1`, 'hello from the far side');
    assert.ok(opened.includes('200 Connection Established'), opened);
    assert.ok(opened.includes('hello from the far side'), opened);

    const refusedPort = await exchange(relay.port, 'CONNECT 127.0.0.1:22 HTTP/1.1');
    assert.ok(refusedPort.includes('403 Forbidden'), refusedPort);
    assert.ok(!refusedPort.includes('200 Connection Established'), refusedPort);

    const refusedHost = await exchange(relay.port, `CONNECT user@127.0.0.1:${TEST_TUNNEL_PORT} HTTP/1.1`);
    assert.ok(refusedHost.includes('403 Forbidden'), refusedHost);
  } finally {
    await relay.close();
    await closeTarget(target);
  }
});

test('a tunnel to a closed port is a bad gateway, not a silent hang', async () => {
  const relay = await startRelay({
    listen: '127.0.0.1',
    port: 0,
    allow: ['127.0.0.1'],
    addressUrl: 'https://address.invalid/ip',
    timeoutMs: 2_000,
    forwardPorts: [CLOSED_PORT],
  });
  try {
    const answer = await exchange(relay.port, `CONNECT 127.0.0.1:${CLOSED_PORT} HTTP/1.1`);
    assert.ok(answer.includes('502 Bad Gateway'), answer);
  } finally {
    await relay.close();
  }
});

test('a caller that is not allowed gets nothing, on the health path or on a tunnel', async () => {
  const relay = await startRelay({ listen: '127.0.0.1', port: 0, allow: ['100.119.112.9'], addressUrl: 'https://address.invalid/ip', timeoutMs: 2_000 });
  try {
    const health = await fetch(`${relay.url}/health`);
    assert.equal(health.status, 403);
    const tunnel = await exchange(relay.port, 'CONNECT 127.0.0.1:443 HTTP/1.1');
    assert.ok(tunnel.includes('403 Forbidden'), tunnel);
  } finally {
    await relay.close();
  }
});
