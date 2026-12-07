// This is the door every GitHub token on the box comes through, so the tests are mostly refusals: a
// mint that works, and then every way a request must be turned away without touching GitHub.
//
// Nothing here uses a real App key. `mint` is exercised with a throwaway RSA key that the fake
// `fetchImpl` never sees used, because its job is to prove the shape of the answer and the request,
// not to be a GitHub client.
import { strict as assert } from 'node:assert';
import { generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { MINTER_HOST, MINTER_PORT, answerTo, createMinter, mint } from './github-minter.ts';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const bearer = (pem: string): string => `Bearer ${Buffer.from(pem).toString('base64')}`;

// A fake GitHub that records what it was asked, so a test can assert the key never left this process
// except inside the one request it was supposed to sign.
const recordingFetch = (answer: { status?: number; body: unknown }) => {
  const calls: { url: string; authorization: string | undefined; method: string | undefined }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), authorization: headers.get('authorization') ?? undefined, method: init?.method });
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 201 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

describe('the GitHub minter', () => {
  it('turns one key into one installation token and answers in the shape a caller reads', async () => {
    const { calls, fetchImpl } = recordingFetch({ body: { token: 'ghs_abc', expires_at: '2026-12-07T19:00:00Z' } });
    const answer = await mint({ app: '6003075', installation: '555', privateKeyPem: privateKey }, { fetchImpl });

    assert.equal(answer.status, 201);
    assert.deepEqual(answer.body, { token: 'ghs_abc', expires_at: '2026-12-07T19:00:00Z' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.github.com/app/installations/555/access_tokens');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].authorization === undefined, false, 'the JWT is the authorization');
    assert.equal(calls[0].authorization?.includes(privateKey), false, 'the key itself is never sent');
  });

  it('refuses an app or installation that is not a number, without calling GitHub', async () => {
    const { calls, fetchImpl } = recordingFetch({ body: { token: 'ghs_abc' } });
    const base = { app: '6003075', installation: '555', privateKeyPem: privateKey };

    for (const bad of [{ app: '6003075/../x' }, { app: '' }, { installation: 'five' }, { installation: '' }]) {
      const answer = await mint({ ...base, ...bad }, { fetchImpl });
      assert.equal(answer.status, 400);
    }
    assert.equal(calls.length, 0);
  });

  it('answers 502 rather than a token when GitHub answers without one', async () => {
    const { fetchImpl } = recordingFetch({ body: {} });
    const answer = await mint({ app: '1', installation: '2', privateKeyPem: privateKey }, { fetchImpl });
    assert.equal(answer.status, 502);
    assert.equal(JSON.stringify(answer.body).includes('ghs_'), false);
  });

  it('lets an error from GitHub through as a message and never as the request', async () => {
    const failing = (async () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 })) as unknown as typeof fetch;
    const server = createMinter({ fetchImpl: failing });
    await new Promise<void>((resolve) => server.listen(0, MINTER_HOST, resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      const response = await fetch(`http://${MINTER_HOST}:${String(port)}/token?app=1&installation=2`, {
        headers: { authorization: bearer(privateKey) },
      });
      assert.equal(response.status, 502);
      const body = await response.text();
      assert.equal(body.includes('Bad credentials'), true, 'the caller is told what GitHub said');
      assert.equal(body.includes('PRIVATE KEY'), false);
      assert.equal(body.includes(privateKey), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('asks for a key when the bearer is missing, malformed, or not a key', async () => {
    const { calls, fetchImpl } = recordingFetch({ body: { token: 'ghs_abc' } });
    const url = '/token?app=1&installation=2';

    for (const authorization of [undefined, '', 'Bearer ', 'token abc', `Bearer ${Buffer.from('hello').toString('base64')}`]) {
      const answer = await answerTo({ method: 'GET', url, authorization }, { fetchImpl });
      assert.equal(answer.status, 401);
    }
    assert.equal(calls.length, 0, 'a request without a key never reaches GitHub');
  });

  it('answers only GET /token', async () => {
    const { fetchImpl } = recordingFetch({ body: { token: 'ghs_abc' } });
    const authorization = bearer(privateKey);

    assert.equal((await answerTo({ method: 'POST', url: '/token', authorization }, { fetchImpl })).status, 405);
    assert.equal((await answerTo({ method: 'GET', url: '/keys', authorization }, { fetchImpl })).status, 404);
  });

  it('listens on loopback only, and on the port its unit sets', async () => {
    assert.equal(MINTER_HOST, '127.0.0.1');
    assert.equal(MINTER_PORT, 4791);
  });

  it('answers a real socket with no cache and no echoed key', async () => {
    const { fetchImpl } = recordingFetch({ body: { token: 'ghs_abc', expires_at: '' } });
    const server = createMinter({ fetchImpl });
    await new Promise<void>((resolve) => server.listen(0, MINTER_HOST, resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      const response = await fetch(`http://${MINTER_HOST}:${String(port)}/token?app=1&installation=2`, {
        headers: { authorization: bearer(privateKey) },
      });
      assert.equal(response.status, 201);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const body = await response.text();
      assert.equal(body.includes(privateKey), false);
      assert.equal(body.includes('PRIVATE KEY'), false);
      assert.equal(JSON.parse(body).token, 'ghs_abc');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('runs no main when it is imported rather than started', () => {
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', "await import('./github-minter.ts')"], {
      cwd: join(import.meta.dirname),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(output, '', 'importing it must not start a listener');
  });
});
