// The answer to an approval request. The link in the message carries the run and its one-time
// token; this route hands both to the card machine over the Unix socket, and the machine decides
// whether the token is still good. Nothing here holds a key or reads a file.

import { askCardMachine, RESUME_SUFFIX, resumeBody, RUN_ROUTE } from '../../../lib/card-machine.ts';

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
  const asked = resumeBody(body);
  if (typeof asked === 'string') {
    return Response.json({ error: asked }, { status: 400, headers: NO_STORE });
  }
  const { run, ...answer } = asked;
  try {
    const reply = await askCardMachine(`${RUN_ROUTE}${String(run)}${RESUME_SUFFIX}`, 'POST', JSON.stringify(answer));
    return Response.json(reply.body, { status: reply.status, headers: NO_STORE });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json(
      { error: `Mission control could not reach the card machine: ${message}` },
      { status: 503, headers: NO_STORE },
    );
  }
}
