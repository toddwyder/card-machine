import { openPullRequestUrls } from '../../scripts/linear-cli.ts';

const endpoint = 'https://api.linear.app/graphql';
const readyQuery = `query DashboardReady($after: String) {
  issues(first: 100, after: $after, orderBy: createdAt,
    filter: { team: { name: { eq: "Julia-next" } }, state: { name: { eq: "Ready" } } }) {
    nodes { id identifier title createdAt state { name } team { name } }
    pageInfo { hasNextPage endCursor }
  }
}`;

export type LinearOptions = { apiKey?: string; fetchImpl?: typeof fetch };

// A Ready card as the queue offers it: the row's text and the id Start acts on.
export type ReadyCard = { id: string; identifier: string; title: string; createdAt: string };

// The whole card Start hands the session, read fresh from Linear. `pullRequest` is the one open
// pull request Linear attaches to the card, if any: the run continues it instead of opening one.
export type CardDetails = {
  id: string; identifier: string; title: string; description: string; url: string;
  repo: string | null; project: string | null; pullRequest: string | null;
};

// Linear's reply is JSON written by someone else, so it is `unknown` until a guard here reads it.
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isTimeout = (error: unknown): boolean => isRecord(error) && (error.name === 'TimeoutError' || error.name === 'AbortError');

const unreachable = () => new Error('Linear connection failure. The dashboard could not reach Linear.');
const unreachableSlow = () => new Error('Linear connection failure. The dashboard could not reach Linear within 10 seconds.');
const replyIncomplete = () => new Error('Linear connection failure. Linear ended its reply before it was complete.');
const replySlow = () => new Error('Linear connection failure. Linear did not finish its reply within 10 seconds.');

async function readReply(response: Response): Promise<string> {
  try { return await response.text(); }
  catch (error) { throw isTimeout(error) ? replySlow() : replyIncomplete(); }
}

function providerReason(body: unknown, apiKey: string): string {
  if (!isRecord(body) || !Array.isArray(body.errors) || !body.errors.length) return '';
  const reason = body.errors.map(x => isRecord(x) && typeof x.message === 'string' ? x.message : 'Unknown provider error').join('; ');
  return ` ${reason.split(apiKey).join('[redacted]').slice(0, 400)}`;
}

export async function listReady({ apiKey = process.env.LINEAR_API_KEY, fetchImpl = fetch }: LinearOptions = {}): Promise<ReadyCard[]> {
  if (!apiKey) throw new Error('Linear configuration failure. LINEAR_API_KEY is missing.');
  const cards = new Map<string, ReadyCard>();
  const cursors = new Set<string>();
  let after: string | null = null;
  do {
    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(10000),
        headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: readyQuery, variables: { after } }),
      });
    } catch (error) {
      throw isTimeout(error) ? unreachableSlow() : unreachable();
    }
    const text = await readReply(response);
    let body: unknown;
    try { body = JSON.parse(text); }
    catch { body = undefined; }
    if (!response.ok) throw new Error(`Linear request failed. HTTP ${response.status}.${providerReason(body, apiKey)}`);
    if (body === undefined) throw new Error('Linear returned a malformed response. Expected JSON.');
    if (isRecord(body) && Array.isArray(body.errors) && body.errors.length) {
      throw new Error(`Linear request failed.${providerReason(body, apiKey)}`);
    }
    const data = isRecord(body) ? body.data : undefined;
    const connection = isRecord(data) ? data.issues : undefined;
    if (!isRecord(connection) || !Array.isArray(connection.nodes) ||
        !isRecord(connection.pageInfo) || typeof connection.pageInfo.hasNextPage !== 'boolean') {
      throw new Error('Linear returned a malformed Ready list.');
    }
    for (const card of connection.nodes) {
      if (!isRecord(card) || typeof card.id !== 'string' || !card.id ||
          typeof card.identifier !== 'string' || !/^JUL-\d+$/.test(card.identifier) ||
          typeof card.title !== 'string' || !card.title.trim() ||
          typeof card.createdAt !== 'string' || !Number.isFinite(Date.parse(card.createdAt)) ||
          !isRecord(card.state) || card.state.name !== 'Ready' || !isRecord(card.team) || card.team.name !== 'Julia-next') {
        throw new Error('Linear returned an unexpected card in the Ready list.');
      }
      if (cards.has(card.id)) throw new Error('Linear returned a duplicate card. Reload the list.');
      cards.set(card.id, { id: card.id, identifier: card.identifier, title: card.title, createdAt: card.createdAt });
    }
    const endCursor = connection.pageInfo.endCursor;
    after = connection.pageInfo.hasNextPage && typeof endCursor === 'string' && endCursor ? endCursor : null;
    if (connection.pageInfo.hasNextPage && (after === null || cursors.has(after))) {
      throw new Error('Linear returned invalid pagination for the Ready list.');
    }
    if (after !== null) cursors.add(after);
  } while (after);
  return [...cards.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.identifier.localeCompare(b.identifier));
}

export async function getReadyCard(identifier: string, options?: LinearOptions): Promise<ReadyCard | null> {
  return (await listReady(options)).find(card => card.identifier === identifier) ?? null;
}

const cardQuery = `query DashboardCard($id: String!) {
  issue(id: $id) {
    id identifier title description url createdAt
    state { name }
    team { name }
    project { name labels(first: 20) { nodes { name parent { name } } } }
    attachments(first: 100) { nodes { sourceType url metadata } }
  }
}`;

// A card's repo is named once, by the one label from the Repo group on its project. Anything else
// (no project, no such label, two of them) leaves Start with nothing to route the card to, so the
// reader returns no repo and Start refuses the card rather than guess.
function repoOf(project: unknown): { repo: string | null; project: string | null } {
  if (project === null || project === undefined) return { repo: null, project: null };
  if (!isRecord(project) || typeof project.name !== 'string' || !project.name.trim() ||
      !isRecord(project.labels) || !Array.isArray(project.labels.nodes)) {
    throw new Error('Linear returned an unexpected card.');
  }
  const named = project.labels.nodes.filter((label): label is Record<string, unknown> =>
    isRecord(label) && isRecord(label.parent) && label.parent.name === 'Repo');
  if (named.length > 1) throw new Error('Linear returned an unexpected card.');
  const repo = named[0]?.name;
  return { repo: typeof repo === 'string' && repo.trim() ? repo : null, project: project.name };
}

// The whole card Start hands the session, read fresh so the session works from what Linear holds
// now. A card that is not Ready and in Julia-next is refused rather than started.
export async function getCard(identifier: string, { apiKey = process.env.LINEAR_API_KEY, fetchImpl = fetch }: LinearOptions = {}): Promise<CardDetails> {
  if (!apiKey) throw new Error('Linear configuration failure. LINEAR_API_KEY is missing.');
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(10000),
      headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: cardQuery, variables: { id: identifier } }),
    });
  } catch (error) {
    throw isTimeout(error) ? unreachableSlow() : unreachable();
  }
  const text = await readReply(response);
  let body: unknown;
  try { body = JSON.parse(text); }
  catch { body = undefined; }
  if (!response.ok) throw new Error(`Linear request failed. HTTP ${response.status}.${providerReason(body, apiKey)}`);
  if (body === undefined) throw new Error('Linear returned a malformed response. Expected JSON.');
  if (isRecord(body) && Array.isArray(body.errors) && body.errors.length) {
    throw new Error(`Linear request failed.${providerReason(body, apiKey)}`);
  }
  const data = isRecord(body) ? body.data : undefined;
  const card = isRecord(data) ? data.issue : undefined;
  if (!isRecord(card) || typeof card.id !== 'string' || !card.id ||
      typeof card.identifier !== 'string' || !/^JUL-\d+$/.test(card.identifier ?? '') || card.identifier !== identifier ||
      typeof card.title !== 'string' || !card.title.trim() ||
      typeof card.url !== 'string' || !card.url.startsWith('https://linear.app/') ||
      (card.description !== null && card.description !== undefined && typeof card.description !== 'string')) {
    throw new Error('Linear returned an unexpected card.');
  }
  if (!isRecord(card.state) || card.state.name !== 'Ready' || !isRecord(card.team) || card.team.name !== 'Julia-next') {
    throw new Error(`Card ${identifier} is not Ready in Julia-next.`);
  }
  const { repo, project } = repoOf(card.project);
  // A card runs on the one pull request Linear attaches to it. Two open pull requests leave Start
  // nothing to choose from, so the card is refused rather than guessed between.
  const attachments = isRecord(card.attachments) ? card.attachments : {};
  const open = openPullRequestUrls(attachments.nodes);
  if (open.length > 1) {
    throw new Error(`Linear returned an unexpected card. It attaches ${open.length} open pull requests: ${open.join(', ')}.`);
  }
  return {
    id: card.id,
    identifier: card.identifier,
    title: card.title,
    description: typeof card.description === 'string' ? card.description : '',
    url: card.url,
    repo,
    project,
    pullRequest: open[0] ?? null,
  };
}
