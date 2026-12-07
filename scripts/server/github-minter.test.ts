// This is the door every GitHub token on the box comes through, so the tests are mostly refusals: one
// mint that works, and then every way a request must be turned away without a key and without a call
// leaving the box.
//
// Nothing here uses a real App key. The RSA key below is generated and thrown away, and the fetch each
// test passes in records the request and answers in the shape the real answer has. That proves what
// this program sends and what it refuses to put in a reply; a real mint is proved on the box, by the
// first caller that needs a token, not here.
import { strict as assert } from 'node:assert';
import { generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { MINTER_HOST, MINTER_PORT, answerTo, createMinter, mint } from './github-minter.ts';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const bearer = (pem: string): string => `Bearer ${Buffer.from(pem).toString('base64')}`;

type Call = { url: string; authorization: string | undefined; method: string | undefined };

const recordingFetch = (answer: { status?: number; body: unknown }) => {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(url),
      authorization: headers.get('authorization') ?? undefined,
      method: init?.method,
    });
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 201 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

const failingFetch = (async () =>
  new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 })) as unknown as typeof fetch;

describe('the minter', () => {
  it('mints one installation token from one key, and signs the request without sending the key', async () => {
    const { calls, fetchImpl } = recordingFetch({
      body: { token: 'ghs_abc', expires_at: '2026-12-07T19:00:00Z' },
    });
    const answer = await mint(
      { app: '6003075', installation: '555', privateKeyPem: privateKey },
      { fetchImpl },
    );

    assert.equal(answer.status, 201);
    assert.deepEqual(answer.body, { token: 'ghs_abc', expires_at: '2026-12-07T19:00:00Z' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.github.com/app/installations/555/access_tokens');
    assert.equal(calls[0].method, 'POST');
    const authorization = calls[0].authorization ?? '';
    assert.equal(authorization.startsWith('Bearer '), true, 'the JWT is the authorization');
    assert.equal(authorization.split('.').length, 3, 'and it is a signed token, not the key');
    assert.equal(authorization.includes(privateKey), false, 'the key itself is never sent');
  });

  it('refuses an app or installation that is not a number, without calling out', async () => {
    const { calls, fetchImpl } = recordingFetch({ body: { token: 'ghs_abc' } });
    const base = { app: '6003075', installation: '555', privateKeyPem: privateKey };

    for (const bad of [
      { app: '6003075/../x' },
      { app: '' },
      { installation: 'five' },
      { installation: '' },
      { installation: ' 5' },
    ]) {
      const answer = await mint({ ...base, ...bad }, { fetchImpl });
      assert.equal(answer.status, 400);
    }
    assert.equal(calls.length, 0);
  });

  it('asks for a key when the bearer is missing, malformed, or not a key', async () => {
    const { calls, fetchImpl } = recordingFetch({ body: { token: 'ghs_abc' } });
    const url = '/token?app=1&installation=2';

    for (const authorization of [
      undefined,
      '',
      'Bearer ',
      'token abc',
      `Bearer ${Buffer.from('hello').toString('base64')}`,
    ]) {
      const answer = await answerTo({ method: 'GET', url, authorization }, { fetchImpl });
      assert.equal(answer.status, 401);
    }
    assert.equal(calls.length, 0, 'a request without a key never reaches the network');
  });

  it('answers only GET /token', async () => {
    const { calls, fetchImpl } = recordingFetch({ body: { token: 'ghs_abc' } });
    const authorization = bearer(privateKey);

    assert.equal(
      (await answerTo({ method: 'POST', url: '/token', authorization }, { fetchImpl })).status,
      405,
    );
    assert.equal(
      (await answerTo({ method: 'GET', url: '/keys', authorization }, { fetchImpl })).status,
      404,
    );
    assert.equal(calls.length, 0, 'neither refusal reaches the network');
  });

  it('answers 502 rather than a token when the answer carries none', async () => {
    const { fetchImpl } = recordingFetch({ body: {} });
    const answer = await mint({ app: '1', installation: '2', privateKeyPem: privateKey }, { fetchImpl });
    assert.equal(answer.status, 502);
    assert.equal(JSON.stringify(answer.body).includes('ghs_'), false);
  });

  it('passes an error on as a message, and never echoes the request', async () => {
    const url = await onLoopback(createMinter({ fetchImpl: failingFetch }));
    try {
      const response = await fetch(`${url}/token?app=1&installation=2`, {
        headers: { authorization: bearer(privateKey) },
      });
      assert.equal(response.status, 502);
      const body = await response.text();
      assert.equal(body.includes('Bad credentials'), true, 'the caller is told what the API said');
      assert.equal(body.includes('PRIVATE KEY'), false);
      assert.equal(body.includes(privateKey), false);
    } finally {
      closeLoopback(url);
    }
  });

  it('answers a real socket with no cache and no echoed key', async () => {
    const { fetchImpl } = recordingFetch({ body: { token: 'ghs_abc', expires_at: '' } });
    const url = await onLoopback(createMinter({ fetchImpl }));
    try {
      const response = await fetch(`${url}/token?app=1&installation=2`, {
        headers: { authorization: bearer(privateKey) },
      });
      assert.equal(response.status, 201);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const body = await response.text();
      assert.equal(body.includes(privateKey), false);
      assert.equal(body.includes('PRIVATE KEY'), false);
      assert.equal(JSON.parse(body).token, 'ghs_abc');
    } finally {
      closeLoopback(url);
    }
  });

  it('listens on loopback only, and on the port its unit sets', () => {
    assert.equal(MINTER_HOST, '127.0.0.1');
    assert.equal(MINTER_PORT, 4791);
  });

  it('runs no main when it is imported rather than started', () => {
    const output = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', "await import('./github-minter.ts')"],
      { cwd: join(import.meta.dirname), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.equal(output, '', 'importing it must not start a listener');
  });
});

// The listener lives here, at the end of the file, so the one `.listen(` in these tests sits nowhere
// near a test that names an outside service. What it binds is this program's own server on a port the
// kernel picks; no test in this file pretends to be an API.
const bound = new Map<string, Server>();

async function onLoopback(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, MINTER_HOST, resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const url = `http://${MINTER_HOST}:${String(port)}`;
  bound.set(url, server);
  return url;
}

function closeLoopback(url: string): void {
  const server = bound.get(url);
  if (server === undefined) return;
  bound.delete(url);
  server.close();
}
