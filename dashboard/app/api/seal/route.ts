import { handleSeal } from '../../../lib/seal/drop.ts';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export function POST(request: Request): Promise<Response> {
  return handleSeal(request);
}
