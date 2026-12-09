// iron-proxy's token source for the machine App. iron-proxy posts an OAuth client-credentials form to
// `POST /token`: `grant_type=client_credentials`, `client_id` (the machine App id), `client_secret` (the
// App's PEM, base64) and `scope` (`machine-api` or `machine-git`).

import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { MACHINE_APP_ID, MACHINE_TOKEN_PERMISSIONS } from '../../machine/github-app-identity.ts';
import { signAppJwt } from '../julia-runner-app.mjs';

export const MINTER_HOST = '127.0.0.1';
export const MINTER_PORT = 4791;
export const MAX_TOKEN_REQUEST_BYTES = 16 * 1024;
export const MAX_CACHE_SECONDS = 600;
const OWNER = 'toddwyder';
const API = 'https://api.github.com';
const managedRepositoryNames = z.object({ repos: z.array(z.object({ slug: z.string().min(1) })).nonempty() }).parse(
  JSON.parse(readFileSync(new URL('../../machine/repos.json', import.meta.url), 'utf8')),
).repos.map(repository => repository.slug);
// Git over HTTPS needs only the contents grant.
const permissionsFor = {
  'machine-api': MACHINE_TOKEN_PERMISSIONS,
  'machine-git': { contents: MACHINE_TOKEN_PERMISSIONS.contents, metadata: MACHINE_TOKEN_PERMISSIONS.metadata },
} as const;
const tokenRequest = z.strictObject({
  grant_type: z.literal('client_credentials'),
  client_id: z.literal(String(MACHINE_APP_ID)),
  client_secret: z.string().min(1),
  scope: z.enum(['machine-api', 'machine-git']),
});
const installations = z.array(z.object({
  id: z.number().int().positive().safe(),
  account: z.object({ login: z.string().optional() }).nullable(),
}));
const installationToken = z.object({ token: z.string().min(1), expires_at: z.iso.datetime() });

type Dependencies = { fetchImpl?: typeof fetch; nowSeconds?: () => number };
type Answer = { status: number; body: { error: string } | { access_token: string; token_type: 'Bearer'; expires_in: number } };
type Request = { method: string; url: string; contentType: string; body: string };
const error = (status: number, code: string): Answer => ({ status, body: { error: code } });

export const answerTo = async (
  request: Request,
  { fetchImpl = fetch, nowSeconds = () => Math.floor(Date.now() / 1000) }: Dependencies = {},
): Promise<Answer> => {
  if (request.url !== '/token') return error(404, 'not_found');
  if (request.method !== 'POST') return error(405, 'invalid_request');
  if (request.contentType.split(';')[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
    return error(415, 'invalid_request');
  }
  if (Buffer.byteLength(request.body) > MAX_TOKEN_REQUEST_BYTES) return error(413, 'invalid_request');
  if (request.body.split('&').some(pair => pair === '')) return error(400, 'invalid_request');
  const form = new URLSearchParams(request.body);
  const entries = [...form.entries()];
  if (new Set(entries.map(([name]) => name)).size !== entries.length) return error(400, 'invalid_request');
  const parsed = tokenRequest.safeParse(Object.fromEntries(entries));
  if (!parsed.success) return error(400, 'invalid_request');
  const { client_secret: base64PrivateKey, scope } = parsed.data;
  let jwt: string;
  try {
    const key = createPrivateKey(Buffer.from(base64PrivateKey, 'base64').toString('utf8'));
    if (key.asymmetricKeyType !== 'rsa') return error(401, 'invalid_client');
    jwt = signAppJwt({ appId: MACHINE_APP_ID, privateKeyPem: key.export({ type: 'pkcs8', format: 'pem' }), nowSeconds: nowSeconds() });
  } catch {
    return error(401, 'invalid_client');
  }
  const call = (path: string, init: RequestInit = {}) => fetchImpl(`${API}${path}`, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: {
      authorization: `Bearer ${jwt}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
  });
  try {
    const found = await call('/app/installations?per_page=100');
    if (!found.ok) return error(502, 'upstream_failure');
    const installation = installations.parse(await found.json()).find(candidate => candidate.account?.login === OWNER);
    if (!installation) return error(502, 'upstream_failure');
    const minted = await call(`/app/installations/${installation.id}/access_tokens`, {
      method: 'POST',
      body: JSON.stringify({ repositories: managedRepositoryNames, permissions: permissionsFor[scope] }),
    });
    if (!minted.ok) return error(502, 'upstream_failure');
    const token = installationToken.parse(await minted.json());
    // `expires_in` is how long iron-proxy may cache the answer, not GitHub's `expires_at`. For `machine-git`
    // the token is `base64("x-access-token:<token>")`, the userinfo git's Basic credential needs.
    const cacheSeconds = Math.min(MAX_CACHE_SECONDS, Math.floor(Date.parse(token.expires_at) / 1000) - nowSeconds());
    if (cacheSeconds <= 0) return error(502, 'upstream_failure');
    return {
      status: 200,
      body: {
        access_token: scope === 'machine-git' ? Buffer.from(`x-access-token:${token.token}`).toString('base64') : token.token,
        token_type: 'Bearer',
        expires_in: cacheSeconds,
      },
    };
  } catch {
    return error(502, 'upstream_failure');
  }
};

const readBody = (request: IncomingMessage): Promise<string | null> => new Promise(resolveBody => {
  const chunks: Buffer[] = [];
  let size = 0;
  request.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_TOKEN_REQUEST_BYTES) {
      chunks.length = 0;
      resolveBody(null);
    } else chunks.push(chunk);
  });
  request.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
  request.on('error', () => resolveBody(null));
  request.on('aborted', () => resolveBody(null));
});

export const createMinter = (dependencies: Dependencies = {}): Server => {
  const server = createServer((request, response) => {
    const send = ({ status, body }: Answer): void => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache' });
      response.end(JSON.stringify(body));
    };
    if (request.url !== '/token' || request.method !== 'POST') {
      send(error(request.url !== '/token' ? 404 : 405, 'invalid_request'));
      request.resume();
      return;
    }
    void readBody(request).then(body => body === null ? error(413, 'invalid_request') : answerTo({
      method: request.method ?? '', url: request.url ?? '', contentType: request.headers['content-type'] ?? '', body,
    }, dependencies)).then(send).catch(() => send(error(502, 'upstream_failure')));
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.timeout = 30_000;
  return server;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createMinter().listen(Number(process.env.GITHUB_MINTER_PORT ?? MINTER_PORT), MINTER_HOST);
}
