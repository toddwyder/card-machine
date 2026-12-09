import { strict as assert } from 'node:assert';
import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { MACHINE_APP_ID, MACHINE_TOKEN_PERMISSIONS, VERIFIER_APP_ID } from '../../machine/github-app-identity.ts';
import { MAX_CACHE_SECONDS, MAX_TOKEN_REQUEST_BYTES, MINTER_HOST, MINTER_PORT, answerTo, createMinter } from './github-minter.ts';

const keyPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const privateKey = keyPair.privateKey;
const secret = Buffer.from(privateKey).toString('base64');
const ecKey = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

const NOW = 1_800_000_000;
const OWNER = 'toddwyder';
const FORM = 'application/x-www-form-urlencoded';
const repositories = z.object({ repos: z.array(z.object({ slug: z.string() })) }).parse(
  JSON.parse(readFileSync(new URL('../../machine/repos.json', import.meta.url), 'utf8')),
).repos.map(repo => repo.slug);
const isoAt = (secondsFromNow: number): string => new Date((NOW + secondsFromNow) * 1000).toISOString().replace('.000Z', 'Z');

const formOf = (fields: Record<string, string> = {}): string => new URLSearchParams({
  grant_type: 'client_credentials',
  client_id: String(MACHINE_APP_ID),
  client_secret: secret,
  scope: 'machine-api',
  ...fields,
}).toString();

const post = (body: string = formOf(), overrides: { method?: string; url?: string; contentType?: string } = {}) => ({
  method: 'POST', url: '/token', contentType: FORM, body, ...overrides,
});

type Call = { url: string; method: string; headers: Headers; body: string | undefined; redirect: RequestRedirect | undefined; hasSignal: boolean };
type Step = Response | Error;

const recordingFetch = (steps: Step[]) => {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
      redirect: init?.redirect,
      hasSignal: init?.signal instanceof AbortSignal,
    });
    const step = steps[calls.length - 1];
    if (step === undefined) throw new Error('unexpected extra upstream call');
    if (step instanceof Error) throw step;
    return step;
  };
  return { calls, fetchImpl };
};

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const installationList = (...logins: (string | null)[]): Response =>
  json(logins.map((login, index) => ({ id: 900 + index, account: login === null ? null : { login } })));
const tokenReply = (token = 'ghs_minted', secondsFromNow = 3600): Response =>
  json({ token, expires_at: isoAt(secondsFromNow) }, 201);
const working = (token?: string, secondsFromNow?: number) => recordingFetch([installationList('someone-else', OWNER), tokenReply(token, secondsFromNow)]);
const deps = (fetchImpl: typeof fetch) => ({ fetchImpl, nowSeconds: () => NOW });

const refused = async (request: ReturnType<typeof post>, status: number): Promise<void> => {
  const { calls, fetchImpl } = recordingFetch([]);
  const answer = await answerTo(request, deps(fetchImpl));
  assert.equal(answer.status, status, JSON.stringify(request).slice(0, 120));
  assert.equal('error' in answer.body, true);
  assert.equal(calls.length, 0, 'a refused request never reaches the network');
};

describe('the minter token request', () => {
  it('asks GitHub for the owner installation, then mints one token for the managed repositories', async () => {
    const { calls, fetchImpl } = working();
    const answer = await answerTo(post(), deps(fetchImpl));

    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body, { access_token: 'ghs_minted', token_type: 'Bearer', expires_in: MAX_CACHE_SECONDS });
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.url, 'https://api.github.com/app/installations?per_page=100');
    assert.equal(calls[0]?.method, 'GET');
    assert.equal(calls[1]?.url, 'https://api.github.com/app/installations/901/access_tokens');
    assert.equal(calls[1]?.method, 'POST');
    assert.equal(calls[1]?.headers.get('content-type'), 'application/json');
    assert.deepEqual(JSON.parse(calls[1]?.body ?? 'null'), { repositories, permissions: MACHINE_TOKEN_PERMISSIONS });
    assert.deepEqual(repositories, ['card-machine', 'julia-next']);
    for (const call of calls) {
      assert.equal(call.headers.get('accept'), 'application/vnd.github+json');
      assert.equal(call.headers.get('x-github-api-version'), '2022-11-28');
    }
  });

  it('signs a short App JWT for the machine App and never sends the key', async () => {
    const { calls, fetchImpl } = working();
    await answerTo(post(), deps(fetchImpl));

    for (const call of calls) {
      const authorization = call.headers.get('authorization') ?? '';
      assert.equal(authorization.startsWith('Bearer '), true);
      const [header, payload, signature] = authorization.slice('Bearer '.length).split('.');
      assert.equal(typeof signature, 'string');
      const verify = createVerify('RSA-SHA256').update(`${header}.${payload}`);
      assert.equal(verify.verify(createPublicKey(keyPair.publicKey), signature ?? '', 'base64url'), true, 'signed by the secret it was handed');
      const claims = z.object({ iss: z.string(), exp: z.number() }).parse(JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8')));
      assert.equal(claims.iss, String(MACHINE_APP_ID));
      assert.equal(claims.exp - NOW <= 600, true, 'GitHub refuses a JWT that lives over ten minutes');
      assert.equal(claims.exp > NOW, true);
      assert.equal(authorization.includes('PRIVATE KEY'), false);
      assert.equal(authorization.includes(secret), false);
      assert.equal(JSON.stringify(call.body ?? '').includes('PRIVATE KEY'), false);
    }
  });

  it('gives the git scope a base64 Basic credential and only the contents grant', async () => {
    const { calls, fetchImpl } = working('ghs_for_git');
    const answer = await answerTo(post(formOf({ scope: 'machine-git' })), deps(fetchImpl));

    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body, {
      access_token: Buffer.from('x-access-token:ghs_for_git').toString('base64'),
      token_type: 'Bearer',
      expires_in: MAX_CACHE_SECONDS,
    });
    assert.equal('access_token' in answer.body && answer.body.access_token, 'eC1hY2Nlc3MtdG9rZW46Z2hzX2Zvcl9naXQ=');
    assert.deepEqual(JSON.parse(calls[1]?.body ?? 'null'), {
      repositories,
      permissions: { contents: MACHINE_TOKEN_PERMISSIONS.contents, metadata: MACHINE_TOKEN_PERMISSIONS.metadata },
    });
  });

  it('gives the API scope the bare token', async () => {
    const { fetchImpl } = working('ghs_for_api');
    const answer = await answerTo(post(formOf({ scope: 'machine-api' })), deps(fetchImpl));
    assert.deepEqual(answer.body, { access_token: 'ghs_for_api', token_type: 'Bearer', expires_in: MAX_CACHE_SECONDS });
  });

  it('caps the cache lifetime at ten minutes and shortens it to a token that expires sooner', async () => {
    const long = await answerTo(post(), deps(working('ghs_a', 3600).fetchImpl));
    assert.equal('expires_in' in long.body && long.body.expires_in, 600, 'an hour-long token is cached for ten minutes');
    const exactly = await answerTo(post(), deps(working('ghs_b', 600).fetchImpl));
    assert.equal('expires_in' in exactly.body && exactly.body.expires_in, 600);
    const short = await answerTo(post(), deps(working('ghs_c', 90).fetchImpl));
    assert.equal('expires_in' in short.body && short.body.expires_in, 90, 'the cache never outlives the token');
  });

  it('refuses a token that is already expired, and sends none of it back', async () => {
    for (const secondsFromNow of [0, -5, -3600]) {
      const answer = await answerTo(post(), deps(working('ghs_stale', secondsFromNow).fetchImpl));
      assert.deepEqual(answer, { status: 502, body: { error: 'upstream_failure' } });
    }
  });
});

describe('what the minter refuses before any call leaves the box', () => {
  it('answers only POST /token with a form body', async () => {
    await refused(post(formOf(), { url: '/keys' }), 404);
    await refused(post(formOf(), { url: '/token?scope=machine-git' }), 404);
    await refused(post(formOf(), { url: '/token/' }), 404);
    await refused(post(formOf(), { method: 'GET' }), 405);
    await refused(post(formOf(), { method: 'PUT' }), 405);
    await refused(post(formOf(), { contentType: 'application/json' }), 415);
    await refused(post(formOf(), { contentType: '' }), 415);
    await refused(post(formOf(), { contentType: 'text/plain' }), 415);
  });

  it('accepts the form content type with a parameter or other casing', async () => {
    for (const contentType of [`${FORM}; charset=UTF-8`, FORM.toUpperCase()]) {
      const answer = await answerTo(post(formOf(), { contentType }), deps(working().fetchImpl));
      assert.equal(answer.status, 200, contentType);
    }
  });

  it('refuses a wrong grant type, client id, scope, or a missing or empty field', async () => {
    const wrongFields: Record<string, string>[] = [
      { grant_type: 'password' },
      { grant_type: '' },
      { client_id: String(VERIFIER_APP_ID) },
      { client_id: `0${MACHINE_APP_ID}` },
      { client_id: `${MACHINE_APP_ID} ` },
      { client_id: '' },
      { client_secret: '' },
      { scope: 'machine-admin' },
      { scope: 'verifier' },
      { scope: 'Machine-Git' },
      { scope: '' },
    ];
    for (const bad of wrongFields) {
      await refused(post(formOf(bad)), 400);
    }
    for (const missing of ['grant_type', 'client_id', 'client_secret', 'scope']) {
      const form = new URLSearchParams(formOf());
      form.delete(missing);
      await refused(post(form.toString()), 400);
    }
    await refused(post(''), 400);
  });

  it('refuses a field it does not know, so a caller cannot pick an installation, owner, repository or App', async () => {
    for (const name of ['installation_id', 'installation', 'owner', 'repositories', 'repository_ids', 'permissions', 'app_id', 'verifier', '__proto__', 'constructor']) {
      await refused(post(`${formOf()}&${new URLSearchParams({ [name]: '1' }).toString()}`), 400);
    }
    for (const stray of [`${formOf()}&`, `&${formOf()}`, formOf().replace('&scope', '&&scope')]) await refused(post(stray), 400);
  });

  it('refuses a field sent twice, even with the same value', async () => {
    for (const name of ['grant_type', 'client_id', 'client_secret', 'scope']) {
      const form = new URLSearchParams(formOf());
      await refused(post(`${form.toString()}&${new URLSearchParams({ [name]: form.get(name) ?? '' }).toString()}`), 400);
    }
    await refused(post(`${formOf()}&scope=machine-git`), 400);
  });

  it('refuses a body over the limit, counted in bytes', async () => {
    await refused(post(formOf({ client_secret: 'a'.repeat(MAX_TOKEN_REQUEST_BYTES) })), 413);
    await refused(post(`${formOf()}&x=${'é'.repeat(MAX_TOKEN_REQUEST_BYTES / 2)}`), 413);
  });

  it('refuses a secret that is not an RSA key, without echoing it', async () => {
    for (const client_secret of [
      'not-base64!!',
      Buffer.from('hello').toString('base64'),
      Buffer.from(privateKey.slice(0, 80)).toString('base64'),
      Buffer.from(ecKey).toString('base64'),
      Buffer.from(keyPair.publicKey).toString('base64'),
    ]) {
      const { calls, fetchImpl } = recordingFetch([]);
      const answer = await answerTo(post(formOf({ client_secret })), deps(fetchImpl));
      assert.deepEqual(answer, { status: 401, body: { error: 'invalid_client' } });
      assert.equal(calls.length, 0);
    }
  });
});

describe('when GitHub does not answer the way it should', () => {
  const failure = { status: 502, body: { error: 'upstream_failure' } };
  const leaky = 'ghs_leaked Bad credentials PRIVATE KEY';

  const cases: [string, Step[]][] = [
    ['the installation list is refused', [json({ message: leaky }, 401)]],
    ['the installation list is not JSON', [new Response(leaky, { status: 200 })]],
    ['the installation list has the wrong shape', [json({ installations: [] })]],
    ['an installation has no numeric id', [json([{ id: '901', account: { login: OWNER } }])]],
    ['the list is empty', [json([])]],
    ['only another owner has the App', [installationList('someone-else')]],
    ['the owner differs only in case', [installationList('ToddWyder')]],
    ['the only installation has no account', [installationList(null)]],
    ['the token request is refused', [installationList(OWNER), json({ message: leaky }, 403)]],
    ['the token request is unprocessable', [installationList(OWNER), json({ message: leaky }, 422)]],
    ['the token reply has no token', [installationList(OWNER), json({ expires_at: isoAt(3600) }, 201)]],
    ['the token reply has an empty token', [installationList(OWNER), json({ token: '', expires_at: isoAt(3600) }, 201)]],
    ['the token reply has no expiry', [installationList(OWNER), json({ token: 'ghs_x' }, 201)]],
    ['the token reply has an unreadable expiry', [installationList(OWNER), json({ token: 'ghs_x', expires_at: 'tomorrow' }, 201)]],
    ['the token reply is not JSON', [installationList(OWNER), new Response(leaky, { status: 201 })]],
    ['the first call throws', [new Error(leaky)]],
    ['the second call throws', [installationList(OWNER), new Error(leaky)]],
    ['a redirect is refused by the fetch', [new TypeError(`fetch failed: redirect to https://evil.example ${leaky}`)]],
  ];

  for (const [name, steps] of cases) {
    it(`answers one fixed 502 and nothing upstream when ${name}`, async () => {
      const { fetchImpl } = recordingFetch(steps);
      const answer = await answerTo(post(), deps(fetchImpl));
      assert.deepEqual(answer, failure);
      const text = JSON.stringify(answer);
      for (const secretText of ['ghs_', 'Bad credentials', 'PRIVATE KEY', 'evil.example', secret]) assert.equal(text.includes(secretText), false, secretText);
    });
  }

  it('never follows a redirect, and bounds each call in time', async () => {
    const { calls, fetchImpl } = working();
    await answerTo(post(), deps(fetchImpl));
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.redirect, 'error');
      assert.equal(call.hasSignal, true);
    }
  });

  it('stops after the installation list when the owner has no installation, so no token is requested', async () => {
    const { calls, fetchImpl } = recordingFetch([installationList('someone-else')]);
    await answerTo(post(), deps(fetchImpl));
    assert.equal(calls.length, 1);
  });

  it('uses the owner installation id, not the first or a caller-chosen one', async () => {
    const { calls, fetchImpl } = recordingFetch([
      json([{ id: 1, account: { login: 'someone-else' } }, { id: 2, account: null }, { id: 3, account: { login: OWNER } }]),
      tokenReply(),
    ]);
    await answerTo(post(), deps(fetchImpl));
    assert.equal(calls[1]?.url, 'https://api.github.com/app/installations/3/access_tokens');
  });
});

describe('the minter over a real socket', () => {
  const send = (url: string, init: RequestInit = {}) => fetch(`${url}/token`, {
    method: 'POST',
    headers: { 'content-type': FORM },
    body: formOf(),
    ...init,
  });

  it('answers a form POST with no caching and no key in the reply', async () => {
    const { calls, fetchImpl } = working('ghs_socket');
    const url = await onLoopback(createMinter({ fetchImpl, nowSeconds: () => NOW }));
    try {
      const response = await send(url);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('pragma'), 'no-cache');
      assert.equal(response.headers.get('content-type'), 'application/json');
      const text = await response.text();
      assert.deepEqual(JSON.parse(text), { access_token: 'ghs_socket', token_type: 'Bearer', expires_in: MAX_CACHE_SECONDS });
      assert.equal(text.includes('PRIVATE KEY'), false);
      assert.equal(text.includes(secret), false);
      assert.equal(calls.length, 2);
    } finally {
      closeLoopback(url);
    }
  });

  it('refuses the wrong path, method, content type and an oversized body without calling out', async () => {
    const { calls, fetchImpl } = recordingFetch([]);
    const url = await onLoopback(createMinter({ fetchImpl, nowSeconds: () => NOW }));
    try {
      assert.equal((await fetch(`${url}/keys`, { method: 'POST', headers: { 'content-type': FORM }, body: formOf() })).status, 404);
      assert.equal((await fetch(`${url}/token?scope=machine-git`, { method: 'POST', headers: { 'content-type': FORM }, body: formOf() })).status, 404);
      assert.equal((await fetch(`${url}/token`)).status, 405, 'there is no GET /token');
      assert.equal((await fetch(`${url}/token`, { method: 'PUT', headers: { 'content-type': FORM }, body: formOf() })).status, 405);
      assert.equal((await send(url, { headers: { 'content-type': 'application/json' } })).status, 415);
      const big = await send(url, { body: formOf({ client_secret: 'a'.repeat(MAX_TOKEN_REQUEST_BYTES * 2) }) });
      assert.equal(big.status, 413);
      assert.deepEqual(await big.json(), { error: 'invalid_request' });
      assert.equal(calls.length, 0);
    } finally {
      closeLoopback(url);
    }
  });

  it('answers a 502 over the socket without the upstream body', async () => {
    const { fetchImpl } = recordingFetch([json({ message: 'Bad credentials' }, 401)]);
    const url = await onLoopback(createMinter({ fetchImpl, nowSeconds: () => NOW }));
    try {
      const response = await send(url);
      assert.equal(response.status, 502);
      const text = await response.text();
      assert.deepEqual(JSON.parse(text), { error: 'upstream_failure' });
      assert.equal(text.includes('Bad credentials'), false);
    } finally {
      closeLoopback(url);
    }
  });

  it('is bound to loopback on the port its unit sets', () => {
    assert.equal(MINTER_HOST, '127.0.0.1');
    assert.equal(MINTER_PORT, 4791);
  });

  it('opens no socket and runs no main when it is imported rather than started', () => {
    const output = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', "const minter = await import('./github-minter.ts'); console.log(typeof minter.createMinter)"],
      { cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000, env: { ...process.env, GITHUB_MINTER_PORT: '0' } },
    );
    assert.equal(output, 'function\n', 'the import returned and left nothing listening, or the child would not have exited');
  });
});

const bound = new Map<string, Server>();

async function onLoopback(server: Server): Promise<string> {
  await new Promise<void>(resolveListening => server.listen(0, MINTER_HOST, resolveListening));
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
  server.closeAllConnections();
}
