// Start: the one action mission control has. It relays the card to the card machine over the Unix
// socket, which takes the admission and starts the run. Nothing here holds a key or reads a file.

import { askCardMachine, START_ROUTE, startBody } from '../../../lib/card-machine.ts';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const runtime = 'nodejs';

const NO_STORE = { 'cache-control': 'no-store' };

export async function POST(request?: Request): Promise<Response> {
  let body: unknown = null;
  if (request) {
    try {
      body = await request.json();
    } catch {
      body = null;
    }
  }
  const asked = startBody(body);
  if (typeof asked === 'string') {
    return Response.json({ error: asked }, { status: 400, headers: NO_STORE });
  }
  try {
    const reply = await askCardMachine(START_ROUTE, 'POST', JSON.stringify(asked));
    return Response.json(reply.body, { status: reply.status, headers: NO_STORE });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json(
      { error: `Mission control could not reach the card machine: ${message}` },
      { status: 503, headers: NO_STORE },
    );
  }
}
