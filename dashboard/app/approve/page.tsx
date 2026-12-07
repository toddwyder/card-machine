import { AnswerCard } from './answer-card.tsx';

export const dynamic = 'force-dynamic';

interface ApprovePageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function ApprovePage({ searchParams }: ApprovePageProps) {
  const params = await searchParams;
  const first = (value: string | string[] | undefined): string => (typeof value === 'string' ? value : '');
  return (
    <main>
      <h1>Answer a run</h1>
      <AnswerCard run={first(params.run)} token={first(params.token)} answer={first(params.answer)} />
    </main>
  );
}
