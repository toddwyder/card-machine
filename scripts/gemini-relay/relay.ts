#!/usr/bin/env node
// The relay the Gemini seat reaches the internet through.
//
// The Antigravity CLI refuses this server's address ("User location is not supported for the API
// use"), so the seat's own traffic — and nothing else's — leaves through Todd's home connection.
// This file runs on Todd's laptop, listens on its Tailscale address, and does three things:
//
//   CONNECT host:443   a tunnel to that host, opened only for an allowed caller and an allowed port
//   GET /health        {ok:true}, answered here with no network call at all
//   GET /address       the address the internet sees this laptop at, fetched from here, so the
//                      route check can prove the seat's traffic left through this connection
//
// It refuses to start without an allowed caller and without an address to listen on, because a
// forwarder that accepts the world is an open proxy and one that listens on every interface is a
// forwarder anyone on the local network can use. The Tailscale ACL on this port is the second lock:
// only the server's node may reach it.
//
// node scripts/gemini-relay/relay.ts --listen 100.99.124.34 --allow 100.119.112.9

import { createServer } from 'node:http';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';

export type RelayOptions = {
  listen: string;
  port: number;
  allow: string[];
  addressUrl: string;
  timeoutMs: number;
  // The ports a tunnel may be opened to. Nothing on the command line sets this: the relay's own
  // flags cannot widen it, and only code that calls startRelay — the tests — names another set,
  // because a test cannot open a listener on a privileged port.
  forwardPorts?: readonly number[];
};

// The only ports a seat has any use for: the Antigravity API is https, and 80 is there so a plain
// request is tunnelled rather than blocked outright.
export const FORWARD_PORTS: readonly number[] = [80, 443];

const USAGE = 'usage: relay.ts --listen <tailscale address> --allow <caller address> [--allow <caller address> ...] [--port <n>] [--address-url <url>]';

// Addresses arrive as the socket reports them and as the operator typed them, and those differ:
// a dual-stack listener reports an IPv4 caller as ::ffff:100.119.112.9.
export function normalizeAddress(value: string): string {
  let address = String(value ?? '').trim();
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1);
  if (address.toLowerCase().startsWith('::ffff:')) address = address.slice('::ffff:'.length);
  return address.toLowerCase();
}

export function isAllowedSource(remoteAddress: string | undefined, allow: string[]): boolean {
  if (!allow.length) return false;
  const remote = normalizeAddress(remoteAddress ?? '');
  if (!remote) return false;
  return allow.some(entry => normalizeAddress(entry) === remote);
}

// "example.com:443" into a host and a port, or null when it is not a shape a tunnel can be opened
// to. The host may not be empty, may not carry a path, and the port has to be one of ours.
export function parseTarget(url: string, forwardPorts: readonly number[] = FORWARD_PORTS): { host: string; port: number } | null {
  const text = String(url ?? '').trim();
  const split = text.lastIndexOf(':');
  if (split <= 0) return null;
  let host = text.slice(0, split);
  const portText = text.slice(split + 1);
  if (!portText.length || portText.length > 5) return null;
  let digits = true;
  for (const character of portText) {
    if (character < '0' || character > '9') digits = false;
  }
  if (!digits) return null;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host.length) return null;
  if (host.includes('/') || host.includes(' ') || host.includes('@')) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!forwardPorts.includes(port)) return null;
  return { host, port };
}

export function readRelayOptions(argv: string[]): RelayOptions {
  const options: RelayOptions = {
    listen: '',
    port: 4580,
    allow: [],
    addressUrl: 'https://api.ipify.org?format=json',
    timeoutMs: 10_000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag.startsWith('--')) throw new Error(`unknown argument: ${flag}. ${USAGE}`);
    if (value === undefined) throw new Error(`${flag} needs a value. ${USAGE}`);
    index += 1;
    if (flag === '--listen') options.listen = value;
    else if (flag === '--allow') options.allow.push(value);
    else if (flag === '--port') options.port = Number(value);
    else if (flag === '--address-url') options.addressUrl = value;
    else if (flag === '--timeout-seconds') options.timeoutMs = Number(value) * 1000;
    else if (flag === '--timeout-ms') options.timeoutMs = Number(value);
    else throw new Error(`unknown argument: ${flag}. ${USAGE}`);
  }
  if (!options.listen) throw new Error(`the relay needs the address to listen on, so it is not open to every interface. ${USAGE}`);
  if (!options.allow.length) throw new Error(`the relay needs at least one allowed caller, or it is an open proxy. ${USAGE}`);
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error(`not a port: ${options.port}`);
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1) throw new Error(`not a timeout: ${options.timeoutMs}`);
  return options;
}

type Reply = { status: number; body: unknown };

async function answerAddress(options: RelayOptions, fetchImpl: typeof fetch): Promise<Reply> {
  try {
    const response = await fetchImpl(options.addressUrl, { signal: AbortSignal.timeout(options.timeoutMs) });
    if (!response.ok) return { status: 502, body: { error: `the address service answered ${response.status}` } };
    const parsed = (await response.json()) as { ip?: string };
    if (typeof parsed.ip !== 'string' || !parsed.ip.length) {
      return { status: 502, body: { error: 'the address service named no address' } };
    }
    return { status: 200, body: { address: parsed.ip } };
  } catch (error) {
    return { status: 502, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

export type Relay = {
  url: string;
  port: number;
  close: () => Promise<void>;
};

// One server, no timers, no state beyond the open sockets it has to close on the way out.
export function startRelay(options: RelayOptions, fetchImpl: typeof fetch = fetch): Promise<Relay> {
  const sockets = new Set<Duplex>();

  const server = createServer(async (request, response) => {
    const send = (reply: Reply) => {
      const body = JSON.stringify(reply.body);
      response.writeHead(reply.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      response.end(body);
    };
    if (!isAllowedSource(request.socket.remoteAddress, options.allow)) {
      sockets.add(request.socket);
      send({ status: 403, body: { error: 'this relay answers one machine only' } });
      return;
    }
    const path = request.url ?? '';
    if (request.method !== 'GET') {
      send({ status: 405, body: { error: 'this relay only answers GET' } });
      return;
    }
    if (path === '/health') {
      send({ status: 200, body: { ok: true } });
      return;
    }
    if (path === '/address') {
      send(await answerAddress(options, fetchImpl));
      return;
    }
    send({ status: 404, body: { error: `no such path: ${path}` } });
  });

  server.on('connect', (request, client, head) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => client.destroy());
    if (!isAllowedSource(request.socket.remoteAddress, options.allow)) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const target = parseTarget(request.url ?? '', options.forwardPorts ?? FORWARD_PORTS);
    if (!target) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = connect(target.port, target.host);
    sockets.add(upstream);
    upstream.on('close', () => sockets.delete(upstream));
    upstream.on('error', () => {
      sockets.delete(upstream);
      client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    upstream.on('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    client.on('close', () => upstream.destroy());
  });

  return new Promise<Relay>((resolve, reject) => {
    const fail = (error: Error) => reject(error);
    server.on('error', fail);
    server.listen(options.port, options.listen, () => {
      server.removeListener('error', fail);
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : options.port;
      resolve({
        url: `http://${options.listen}:${port}`,
        port,
        close: () =>
          new Promise<void>(done => {
            for (const socket of sockets) socket.destroy();
            sockets.clear();
            server.close(() => done());
          }),
      });
    });
  });
}

async function main(argv: string[]): Promise<void> {
  const options = readRelayOptions(argv);
  const relay = await startRelay(options);
  process.stdout.write(
    `gemini relay: listening on ${relay.url}, forwarding for ${options.allow.join(', ')}\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`gemini relay: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
