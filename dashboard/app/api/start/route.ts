import { startCard } from '../../../lib/card-session.ts';
import { getCard } from '../../../lib/linear.js';
import { readStartModel } from '../../../lib/model-settings.ts';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const refusal = (message: string, status: number): Response => Response.json({ error: message }, { status, headers: { 'cache-control': 'no-store' } });

function isCardIdentifier(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('JUL-')) return false;
  const digits = value.slice(4);
  if (!digits.length) return false;
  for (let i = 0; i < digits.length; i += 1) {
    const code = digits.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

export async function POST(request: Request): Promise<Response> {
  let identifier: unknown;
  try {
    ({ identifier } = await request.json());
  } catch {
    return refusal('Send the card to start.', 400);
  }
  if (!isCardIdentifier(identifier)) return refusal('Send the card to start.', 400);

  let card;
  try {
    card = await getCard(identifier);
  } catch (error) {
    return refusal((error as Error).message, 502);
  }

  try {
    const started = await startCard(card, { model: readStartModel() });
    return Response.json(started, { status: 202, headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return refusal((error as Error).message, (error as Error & { status?: number }).status ?? 500);
  }
}
