import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LinearClient } from '@linear/sdk';

import { commentOnCard, moveCard, readCardNow } from './linear-card.ts';

interface State {
  id: string;
  name: string;
}

interface Move {
  identifier: string;
  stateId: string;
}

interface Note {
  identifier: string;
  body: string;
}

// A client that answers from ordinary data: the team, its states, and the one card under test.
// Nothing here talks to Linear; the tests pin which call the card code makes.
function answers(options: { states?: State[]; issue?: boolean } = {}): {
  createClient: () => LinearClient;
  moves: Move[];
  notes: Note[];
} {
  const states: State[] = options.states ?? [
    { id: 'state-ready', name: 'Ready' },
    { id: 'state-progress', name: 'In Progress' },
    { id: 'state-uat', name: 'UAT' },
    { id: 'state-complete', name: 'Complete' },
  ];
  const moves: Move[] = [];
  const notes: Note[] = [];
  const team = { id: 'team-jul' };
  const card = {
    id: 'issue-438',
    identifier: 'JUL-438',
    title: 'Start a card run',
    url: 'https://linear.app/jul/issue/JUL-438',
    state: Promise.resolve({ id: 'state-ready', name: 'Ready' }),
    team: Promise.resolve(team),
    update: async (patch: { stateId: string }) => {
      moves.push({ identifier: 'JUL-438', stateId: patch.stateId });
    },
  };
  const client = {
    issue: async () => (options.issue === false ? undefined : card),
    workflowStates: async () => ({ nodes: states }),
    createComment: async (input: { issueId: string; body: string }) => {
      notes.push({ identifier: input.issueId, body: input.body });
    },
  } as unknown as LinearClient;
  return { createClient: () => client, moves, notes };
}

describe('reading and moving a card', () => {
  it('reads the card and the state it is in now', async () => {
    const { createClient } = answers();
    const card = await readCardNow('JUL-438', { apiKey: 'key', createClient });
    assert.equal(card.identifier, 'JUL-438');
    assert.equal(card.teamId, 'team-jul');
    assert.equal(card.stateId, 'state-ready');
    assert.equal(card.stateName, 'Ready');
  });

  it('moves the card into the state whose name it was given', async () => {
    const { createClient, moves } = answers();
    const moved = await moveCard('JUL-438', { stateName: 'in progress' }, { apiKey: 'key', createClient });
    assert.deepEqual(moved, { stateId: 'state-progress', stateName: 'In Progress' });
    assert.deepEqual(moves, [{ identifier: 'JUL-438', stateId: 'state-progress' }]);
  });

  it('moves the card back to a recorded state id', async () => {
    const { createClient, moves } = answers();
    const moved = await moveCard('JUL-438', { stateId: 'state-ready' }, { apiKey: 'key', createClient });
    assert.deepEqual(moved, { stateId: 'state-ready', stateName: 'Ready' });
    assert.deepEqual(moves, [{ identifier: 'JUL-438', stateId: 'state-ready' }]);
  });

  it('refuses a state the card’s own team does not have', async () => {
    const { createClient, moves } = answers();
    await assert.rejects(
      () => moveCard('JUL-438', { stateName: 'Shipped' }, { apiKey: 'key', createClient }),
      (error: Error) => error.message.includes('no workflow state named "Shipped"'),
    );
    assert.deepEqual(moves, []);
  });

  it('refuses a move with neither a name nor an id', async () => {
    const { createClient } = answers();
    await assert.rejects(
      () => moveCard('JUL-438', {}, { apiKey: 'key', createClient }),
      (error: Error) => error.message.includes('state name or a state id'),
    );
  });

  it('leaves a note on the card', async () => {
    const { createClient, notes } = answers();
    await commentOnCard('JUL-438', 'Rejected: the second column is wrong.', { apiKey: 'key', createClient });
    assert.deepEqual(notes, [{ identifier: 'issue-438', body: 'Rejected: the second column is wrong.' }]);
  });

  it('says so when the card is not there', async () => {
    const { createClient } = answers({ issue: false });
    await assert.rejects(
      () => readCardNow('JUL-438', { apiKey: 'key', createClient }),
      (error: Error) => error.message.includes('Linear has no card JUL-438'),
    );
  });
});
