import { handleKey } from '../../../../lib/seal/drop.ts';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export function GET(request: Request): Response {
  return handleKey(request);
}
