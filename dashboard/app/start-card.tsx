'use client';

import { useState, type FormEvent } from 'react';

import { BASE_PATH } from '../lib/base-path.mjs';

interface StartAnswer {
  runId?: string;
  reused?: boolean;
  error?: string;
}

export function StartCard() {
  const [card, setCard] = useState('');
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);

  const start = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setAnswer('');
    try {
      const response = await fetch(`${BASE_PATH}/api/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cardId: card }),
      });
      const body = (await response.json()) as StartAnswer;
      if (body.error) setAnswer(body.error);
      else if (body.reused) setAnswer(`${body.runId ?? 'That card'} is already running.`);
      else setAnswer(`Started ${body.runId ?? 'the run'}.`);
    } catch (error) {
      setAnswer(`Mission control could not reach the card machine: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={start}>
      <label htmlFor="card">Card</label>
      <input id="card" name="card" value={card} onChange={event => setCard(event.target.value)} placeholder="JUL-438" />
      <button type="submit" disabled={busy}>Start</button>
      <p role="status">{answer}</p>
    </form>
  );
}
