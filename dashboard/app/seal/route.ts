import { handlePage } from '../../lib/seal/page.ts';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export function GET(request: Request): Response {
  return handlePage(request);
}
