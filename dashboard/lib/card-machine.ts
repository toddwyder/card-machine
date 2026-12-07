// Mission control talks to the card machine over one Unix socket.
//
// The socket directory belongs to card-machine and card-view, so this is the only way the dashboard
// can start a run: no key, no port, and nothing else on the box can open it. This module must not
// import anything from machine/: the workflow (and Mastra with it) belongs to the service, not to
// the Next bundle.

import { request as httpRequest } from 'node:http';

export const DEFAULT_CARD_RUN_SOCKET = '/run/card-machine/mastra.sock';
export const START_ROUTE = '/workflows/cardRun/start';
export const RUN_ROUTE = '/workflow-runs/';
export const RESUME_SUFFIX = '/resume';

export interface CardMachineReply {
  status: number;
  body: Record<string, unknown>;
}

export function cardRunSocket(): string {
  return process.env.CARD_RUN_SOCKET || DEFAULT_CARD_RUN_SOCKET;
}

/** Ask the card machine one question and return whatever it answered, status included. */
export function askCardMachine(
  path: string,
  method: string,
  body?: string,
  socketPath = cardRunSocket(),
): Promise<CardMachineReply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path,
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      },
      reply => {
        const chunks: Buffer[] = [];
        reply.on('data', chunk => chunks.push(Buffer.from(chunk as Buffer)));
        reply.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: Record<string, unknown>;
          try {
            const value = JSON.parse(text) as unknown;
            parsed = value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
          } catch {
            parsed = { error: text.trim() === '' ? 'The card machine answered nothing.' : text };
          }
          resolve({ status: reply.statusCode ?? 500, body: parsed });
        });
      },
    );
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

/** The Start body, checked for shape only: which cards are legal is the card machine's answer. */
export function startBody(body: unknown): Record<string, unknown> | string {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return 'Start needs a card identifier (JUL-438).';
  }
  const asked = body as Record<string, unknown>;
  if (typeof asked.cardId === 'string' && asked.cardId.trim() !== '') return { cardId: asked.cardId.trim() };
  for (const key of ['cards', 'cardIds']) {
    const list = asked[key];
    if (!Array.isArray(list) || list.length === 0) continue;
    const values: string[] = [];
    for (const item of list) {
      if (typeof item !== 'string' || item.trim() === '') return 'Start needs a card identifier (JUL-438).';
      values.push(item.trim());
    }
    return { [key]: values };
  }
  return 'Start needs a card identifier (JUL-438).';
}

/** The one answer a run is waiting for, checked for shape only. */
export function resumeBody(body: unknown): Record<string, unknown> | string {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return 'An answer needs the run and the token from the approval message.';
  }
  const asked = body as Record<string, unknown>;
  const run = typeof asked.run === 'string' ? asked.run.trim() : '';
  const token = typeof asked.token === 'string' ? asked.token.trim() : '';
  const decision = typeof asked.decision === 'string' ? asked.decision.trim() : '';
  if (run === '') return 'An answer needs the run it belongs to.';
  if (token === '') return 'An answer needs the token from the approval message.';
  if (decision !== 'approve' && decision !== 'reject') return 'An answer is approve or reject.';
  const note = typeof asked.note === 'string' ? asked.note.trim() : '';
  return note === '' ? { run, token, decision } : { run, token, decision, note };
}
