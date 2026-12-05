// The Command Code proxy: the one place a model call from an agent leaves this machine.
//
// Agents never hold the Command Code key. Each unit gets a short-lived token from
// `machine/proxy-tokens.ts`, and `machine/unit-runner.ts` writes it into the unit's generated
// settings, so a unit's only route to a model is this loopback listener. The listener forwards
// the OpenAI-compatible request to Command Code with the key it read from the service's systemd
// credential, and answers 401 to anything without a live token.
//
// Run by `card-machine-mastra.service` as user `card-machine` (PLAN 5a).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { proxyTokens, type ProxyTokens } from './proxy-tokens.ts';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4477;
export const DEFAULT_UPSTREAM = 'https://api.commandcode.ai/provider/v1';
export const CREDENTIAL_NAME = 'command-code-key';
/** The operator's own session token: provisioned once, and outlives this process. */
export const HAND_TOKEN_NAME = 'hand-token';

export interface ProxyOptions {
  key: string;
  upstream?: string;
  tokens?: ProxyTokens;
  /** A token an operator's own session presents, kept across proxy restarts. */
  handToken?: string | null;
}

function credentialFile(name: string): string | null {
  const directory = process.env.CREDENTIALS_DIRECTORY;
  if (!directory) return null;
  return join(directory, name);
}

export function readCommandCodeKey(environment = process.env): string {
  const direct = environment.COMMAND_CODE_API_KEY?.trim();
  if (direct) return direct;
  const file = credentialFile(CREDENTIAL_NAME);
  if (file) {
    try {
      const value = readFileSync(file, 'utf8').trim();
      if (value) return value;
    } catch {
      // Fall through to the error below: a service that cannot read its credential must not start.
    }
  }
  throw new Error(
    `The Command Code key is missing: no ${CREDENTIAL_NAME} in $CREDENTIALS_DIRECTORY and no COMMAND_CODE_API_KEY.`,
  );
}

export function readHandToken(environment = process.env): string | null {
  const file = credentialFile(HAND_TOKEN_NAME);
  if (file) {
    try {
      const value = readFileSync(file, 'utf8').trim();
      if (value) return value;
    } catch {
      // No hand token: the proxy still serves run units.
    }
  }
  return environment.COMMAND_CODE_HAND_TOKEN?.trim() || null;
}

/** The upstream path for a request: `/v1/chat/completions` reaches `<upstream>/chat/completions`. */
export function upstreamPath(path: string): string | null {
  const [route = '', query = ''] = path.split('?', 2);
  const prefix = '/v1/';
  if (!route.startsWith(prefix)) return null;
  const rest = route.slice(prefix.length);
  if (!rest) return null;
  for (const segment of rest.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return null;
    if (segment.includes('\\')) return null;
  }
  return `/${rest}${query ? `?${query}` : ''}`;
}

function bearer(request: IncomingMessage): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  const prefix = 'Bearer ';
  if (!header.startsWith(prefix)) return null;
  const token = header.slice(prefix.length).trim();
  return token || null;
}

function refuse(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ error: message }));
}

export function createProxyServer(options: ProxyOptions): Server {
  const tokens = options.tokens ?? proxyTokens;
  const upstream = new URL(options.upstream ?? DEFAULT_UPSTREAM);
  if (options.handToken) tokens.register(options.handToken, 'hand-session');

  return createServer((request, response) => {
    const token = bearer(request);
    if (!token) {
      refuse(response, 401, 'The proxy needs a unit token. Ask the machine for one.');
      return;
    }
    const entry = tokens.check(token);
    if (!entry) {
      refuse(response, 401, 'The proxy does not know this token: it expired, or its unit stopped.');
      return;
    }

    const path = upstreamPath(request.url ?? '');
    if (!path) {
      refuse(response, 404, 'The proxy forwards only /v1/ model calls.');
      return;
    }

    const send = upstream.protocol === 'https:' ? httpsRequest : httpRequest;
    const forwarded = send(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port,
        method: request.method,
        path: `${upstream.pathname.endsWith('/') ? upstream.pathname.slice(0, -1) : upstream.pathname}${path}`,
        headers: {
          authorization: `Bearer ${options.key}`,
          'content-type': request.headers['content-type'] ?? 'application/json',
          accept: request.headers.accept ?? 'application/json',
        },
      },
      (upstreamResponse) => {
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      },
    );

    forwarded.on('error', (error: Error) => {
      if (!response.headersSent) refuse(response, 502, `Command Code did not answer: ${error.message}`);
      else response.end();
    });

    request.pipe(forwarded);
  });
}

export function startProxy(options: ProxyOptions, host = DEFAULT_HOST, port = DEFAULT_PORT): Server {
  const server = createProxyServer(options);
  server.listen(port, host, () => {
    const address = server.address();
    const where = typeof address === 'object' && address ? `${address.address}:${address.port}` : `${host}:${port}`;
    console.log(`card machine proxy listening on ${where}`);
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startProxy(
    { key: readCommandCodeKey(), handToken: readHandToken() },
    process.env.MASTRA_SERVER_HOST || DEFAULT_HOST,
    Number(process.env.MASTRA_SERVER_PORT || DEFAULT_PORT),
  );
}
