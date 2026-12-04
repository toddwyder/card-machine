export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function POST(): Promise<Response> {
  return Response.json(
    { error: 'Cards are stopped for the rebuild.' },
    { status: 503, headers: { 'cache-control': 'no-store' } },
  );
}
