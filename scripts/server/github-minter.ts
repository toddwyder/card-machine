// The GitHub App token minter.
//
// Executor cannot hold a GitHub App key. It has no plugin that signs RS256 — the plugins on the box
// are desktop-settings, encrypted-secrets, example, file-secrets, graphql, keychain, mcp,
// onepassword, openapi, provider-service-split, toolkits and workos-vault — and an RSA signature is
// the only way to become an App. So the one thing that can turn a key into an installation token is
// this file, and it is built to hold nothing: the key arrives in the request, is used to sign one
// JWT, and is never written, cached or logged.
//
// It listens on loopback only. The caller is the Executor instance whose 1Password connection holds
// the key as an API_CREDENTIAL field, which is why the key is base64 in a bearer header rather than
// a credential of this process: a token this file held would be a fifth secret with no reader but
// this file.
//
// The answer is the shape GitHub gives back, narrowed to what a caller needs: `{token, expires_at}`.
// GitHub installation tokens live an hour, so a caller asks per use and never stores one either.

import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubApi as rawGithubApi, signAppJwt } from '../julia-runner-app.mjs';

// The shared helper is JavaScript, so its own type leaves out the options it really reads. The cast is
// in the same place machine/github-app-identity.ts has it, and for the same reason.
const githubApi = rawGithubApi as (
  path: string,
  options: { token: string; method?: string; body?: unknown; fetchImpl?: typeof fetch },
) => Promise<unknown>;

export const MINTER_HOST = '127.0.0.1';
export const MINTER_PORT = 4791;

const DIGITS = '0123456789';

const isDigits = (value: string): boolean => value.length > 0 && value.split('').every((character) => DIGITS.includes(character));

type MinterDependencies = {
  fetchImpl?: typeof fetch;
  nowSeconds?: () => number;
};

type Answer = { status: number; body: Record<string, unknown> };

const json = (status: number, body: Record<string, unknown>): Answer => ({ status, body });

// The bearer is the key, base64, so it survives a header. It is decoded here and nowhere else: the
// variable holding it goes out of scope when this function returns, and no branch puts it in an
// answer or a log line.
const keyFromBearer = (authorization: string | undefined): string | undefined => {
  if (authorization === undefined) return undefined;
  const prefix = 'Bearer ';
  if (!authorization.startsWith(prefix)) return undefined;
  const encoded = authorization.slice(prefix.length).trim();
  if (encoded.length === 0) return undefined;
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  if (!decoded.includes('PRIVATE KEY')) return undefined;
  return decoded;
};

export const mint = async (
  { app, installation, privateKeyPem }: { app: string; installation: string; privateKeyPem: string },
  { fetchImpl = fetch, nowSeconds = () => Math.floor(Date.now() / 1000) }: MinterDependencies = {},
): Promise<Answer> => {
  if (!isDigits(app) || !isDigits(installation)) {
    return json(400, { error: 'app and installation are numbers, and nothing else' });
  }
  const jwt = signAppJwt({ appId: Number(app), privateKeyPem, nowSeconds: nowSeconds() });
  const minted = (await githubApi(`/app/installations/${installation}/access_tokens`, {
    token: jwt,
    method: 'POST',
    fetchImpl,
  })) as { token?: string; expires_at?: string } | null;
  if (typeof minted?.token !== 'string' || minted.token.length === 0) {
    return json(502, { error: 'GitHub answered without a token' });
  }
  return json(201, { token: minted.token, expires_at: minted.expires_at ?? '' });
};

export const answerTo = async (
  { method, url, authorization }: { method: string; url: string; authorization: string | undefined },
  dependencies: MinterDependencies = {},
): Promise<Answer> => {
  if (method !== 'GET') return json(405, { error: 'only GET' });
  const query = new URL(url, 'http://minter.invalid').searchParams;
  if (!url.startsWith('/token')) return json(404, { error: 'only /token' });
  const privateKeyPem = keyFromBearer(authorization);
  if (privateKeyPem === undefined) {
    return json(401, { error: 'send the App private key as a base64 bearer token' });
  }
  return mint(
    { app: query.get('app') ?? '', installation: query.get('installation') ?? '', privateKeyPem },
    dependencies,
  );
};

export const createMinter = (dependencies: MinterDependencies = {}): Server =>
  createServer((request, response) => {
    void answerTo(
      { method: request.method ?? 'GET', url: request.url ?? '/', authorization: request.headers.authorization },
      dependencies,
    )
      .then(({ status, body }) => {
        // An error from GitHub is passed on as a message and never as a request: the key was in one,
        // and a response that echoes the request would put it in the caller's log.
        response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify(body));
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        response.writeHead(502, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ error: message }));
      });
  });

const main = (): void => {
  const port = Number(process.env.GITHUB_MINTER_PORT ?? String(MINTER_PORT));
  const server = createMinter();
  server.listen(port, MINTER_HOST, () => {
    console.log(`github minter on http://${MINTER_HOST}:${String(port)}; it holds no key`);
  });
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
