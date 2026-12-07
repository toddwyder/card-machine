// The Linear side of a card run: read a card, move it between its team's own states, leave a
// note. The machine is the only thing that moves a card; a person's answer decides the move.
//
// State ids are team data, so the move resolves the target by name against the card's own team
// and refuses a name that team does not have, rather than guessing.

import type { LinearClient } from '@linear/sdk';

export type CreateLinearClient = (apiKey: string) => Promise<LinearClient> | LinearClient;

async function defaultClient(apiKey: string): Promise<LinearClient> {
  const { LinearClient } = await import('@linear/sdk');
  return new LinearClient({ apiKey });
}

export interface CardNow {
  identifier: string;
  title: string;
  url: string;
  teamId: string;
  stateId: string;
  stateName: string;
}

export interface CardMove {
  stateId: string;
  stateName: string;
}

async function cardAndTeam(identifier: string, client: LinearClient) {
  const issue = await client.issue(identifier);
  if (!issue) throw new Error(`Linear has no card ${identifier}.`);
  const state = await issue.state;
  const team = await issue.team;
  if (!team) throw new Error(`Card ${identifier} has no team, so its states cannot be read.`);
  return { issue, state, team };
}

export async function readCardNow(
  identifier: string,
  options: { apiKey: string; createClient?: CreateLinearClient },
): Promise<CardNow> {
  const client = await (options.createClient ?? defaultClient)(options.apiKey);
  const { issue, state, team } = await cardAndTeam(identifier, client);
  return {
    identifier: issue.identifier,
    title: issue.title,
    url: issue.url,
    teamId: team.id,
    stateId: state?.id ?? '',
    stateName: state?.name ?? '',
  };
}

/**
 * Move one card into a state named by the caller, or into a state id it already recorded
 * (the card's starting state, restored on Reject).
 */
export async function moveCard(
  identifier: string,
  target: { stateName?: string; stateId?: string },
  options: { apiKey: string; createClient?: CreateLinearClient },
): Promise<CardMove> {
  const client = await (options.createClient ?? defaultClient)(options.apiKey);
  const { issue, team } = await cardAndTeam(identifier, client);

  let stateId = target.stateId ?? '';
  let stateName = '';
  if (!stateId) {
    const wanted = target.stateName ?? '';
    if (wanted === '') throw new Error(`A card move needs a state name or a state id (${identifier}).`);
    const states = await client.workflowStates({ filter: { team: { id: { eq: team.id } } }, first: 100 });
    const match = states.nodes.find(state => state.name.toLowerCase() === wanted.toLowerCase());
    if (!match) throw new Error(`The team on ${identifier} has no workflow state named "${wanted}".`);
    stateId = match.id;
    stateName = match.name;
  }
  await issue.update({ stateId });
  if (stateName === '') {
    const states = await client.workflowStates({ filter: { team: { id: { eq: team.id } } }, first: 100 });
    stateName = states.nodes.find(state => state.id === stateId)?.name ?? '';
  }
  return { stateId, stateName };
}

/** The note a run leaves on a card: the request, the answer, or why a revert could not be made. */
export async function commentOnCard(
  identifier: string,
  body: string,
  options: { apiKey: string; createClient?: CreateLinearClient },
): Promise<void> {
  const client = await (options.createClient ?? defaultClient)(options.apiKey);
  const issue = await client.issue(identifier);
  if (!issue) throw new Error(`Linear has no card ${identifier}.`);
  await client.createComment({ issueId: issue.id, body });
}
