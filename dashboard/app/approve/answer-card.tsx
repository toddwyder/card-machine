'use client';

import { useState, type FormEvent } from 'react';

import { BASE_PATH } from '../../lib/base-path.mjs';

interface ApproveCardProps {
  run: string;
  token: string;
  answer: string;
}

interface AnswerReply {
  runId?: string;
  answered?: string;
  error?: string;
}

/**
 * One run, one answer. The Approve / Reject buttons carry the run and its one-time token to
 * mission control, which asks the card machine. The token is spent by the first answer.
 */
export function AnswerCard({ run, token, answer }: ApproveCardProps) {
  const [note, setNote] = useState('');
  const [said, setSaid] = useState('');
  const [busy, setBusy] = useState(false);

  const missing = run === '' || token === '';

  const send = async (event: FormEvent<HTMLFormElement>, decision: 'approve' | 'reject') => {
    event.preventDefault();
    setBusy(true);
    setSaid('');
    try {
      const response = await fetch(`${BASE_PATH}/api/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ run, token, decision, note: decision === 'reject' ? note : '' }),
      });
      const body = (await response.json()) as AnswerReply;
      if (body.error) setSaid(body.error);
      else if (decision === 'approve') setSaid(`Approved ${body.runId ?? run}. The card moves on.`);
      else setSaid(`Rejected ${body.runId ?? run}. The change is being undone.`);
    } catch (error) {
      setSaid(`Mission control could not reach the card machine: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  if (missing) return <p role="status">This link is missing the run or its token. Open the link from the approval message.</p>;

  return (
    <section>
      <p>
        Run <strong>{run}</strong> is waiting for your answer{answer === '' ? '' : ` (the message said ${answer})`}.
      </p>
      <form onSubmit={event => send(event, 'approve')}>
        <button type="submit" disabled={busy}>Approve</button>
      </form>
      <form onSubmit={event => send(event, 'reject')}>
        <label htmlFor="note">What is wrong?</label>
        <input id="note" name="note" value={note} onChange={event => setNote(event.target.value)} placeholder="The second column is wrong." />
        <button type="submit" disabled={busy}>Reject</button>
      </form>
      <p role="status">{said}</p>
    </section>
  );
}
