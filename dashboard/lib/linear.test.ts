import test from 'node:test';
import assert from 'node:assert/strict';
import { listReady, getReadyCard, getCard } from './linear.ts';

type CardNode = {
  id: string;
  identifier: string;
  title: string;
  createdAt: string;
  state: { name: string };
  team: { name: string };
};

const card = (identifier: string, createdAt = '2026-10-28T00:00:00Z', state = 'Ready'): CardNode => ({
  id: identifier, identifier, title: `Title ${identifier}`, createdAt,
  state: { name: state }, team: { name: 'Julia-next' },
});
const response = (nodes: unknown[], pageInfo: { hasNextPage: boolean; endCursor: unknown } = { hasNextPage: false, endCursor: null }) =>
  Response.json({ data: { issues: { nodes, pageInfo } } });
const opts = (fetchImpl: typeof fetch) => ({ apiKey: 'test-secret', fetchImpl });

test('reads every page fresh and sorts every Ready card newest first', async () => {
  const calls: RequestInit[] = [];
  const options = opts(async (_url, init) => {
    if (!init) throw new Error('expected a request');
    calls.push(init);
    const { variables, query } = JSON.parse(String(init.body));
    assert.ok(query.includes('Julia-next'));
    assert.match(query, /Ready/);
    return variables.after === null
      ? response([card('JUL-1')], { hasNextPage: true, endCursor: 'next' })
      : response([card('JUL-2', '2026-10-29T00:00:00Z')]);
  });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await listReady(options)).map(x => x.identifier), ['JUL-2', 'JUL-1']);
  }
  assert.equal(calls.length, 4);
  assert.ok(calls.every(x => x.cache === 'no-store'));
});

test('does not list cards outside Ready or Julia-next', async () => {
  await assert.rejects(listReady(opts(async () => response([card('JUL-3', undefined, 'Backlog')]))), /unexpected card/);
  const otherTeam = { ...card('JUL-3'), team: { name: 'Other' } };
  await assert.rejects(listReady(opts(async () => response([otherTeam]))), /unexpected card/);
});

test('only a valid empty response becomes an empty list', async () => {
  assert.deepEqual(await listReady(opts(async () => response([]))), []);
  for (const body of [{}, { data: {} }, { data: { issues: { nodes: [] } } }]) {
    await assert.rejects(listReady(opts(async () => Response.json(body))), /malformed/);
  }
  await assert.rejects(listReady(opts(async () => response([{ ...card('JUL-1'), title: null }]))), /unexpected card/);
});

test('names configuration, provider, HTTP and connection failures without leaking the key', async () => {
  await assert.rejects(listReady({ apiKey: '' }), /LINEAR_API_KEY/);
  await assert.rejects(listReady(opts(async () => Response.json({ errors: [{ message: 'Permission denied test-secret' }] }))), /Permission denied \[redacted\]/);
  await assert.rejects(listReady(opts(async () => new Response('unavailable', { status: 503 }))), /HTTP 503\.$/);
  await assert.rejects(listReady(opts(async () => { throw new Error('test-secret'); })), /could not reach Linear/);
});

test('non-2xx replies keep the provider explanation, stay bounded and survive non-JSON bodies', async () => {
  const reply = (body: string, status: number) => opts(async () => new Response(body, { status }));
  await assert.rejects(listReady(reply(JSON.stringify({ errors: [{ message: 'Field "team" is unknown test-secret' }] }), 400)), /HTTP 400\. Field "team" is unknown \[redacted\]/);
  await assert.rejects(listReady(reply('<html>Bad gateway</html>', 502)), /HTTP 502\.$/);
  await assert.rejects(listReady(reply('', 401)), /HTTP 401\.$/);
  const long = await listReady(reply(JSON.stringify({ errors: [{ message: 'x'.repeat(5000) }] }), 500)).catch(error => error);
  assert.match(long.message, /^Linear request failed\. HTTP 500\. x+$/);
  assert.ok(long.message.length < 500, `explanation should be bounded, got ${long.message.length} characters`);
});

test('replies that fail partway through are connection failures, not malformed JSON', async () => {
  const brokenReply = (name: string) => async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"data":{"issues":'));
      controller.error(Object.assign(new Error('reply broke'), { name }));
    },
  }), { status: 200 });
  await assert.rejects(listReady(opts(brokenReply('AbortError'))), /did not finish its reply within 10 seconds/);
  await assert.rejects(listReady(opts(brokenReply('Error'))), /ended its reply before it was complete/);
  await assert.rejects(listReady(opts(async () => { throw Object.assign(new Error('slow'), { name: 'TimeoutError' }); })), /could not reach Linear within 10 seconds/);
  const aborted = await listReady(opts(brokenReply('AbortError'))).catch(error => error);
  assert.doesNotMatch(aborted.message, /malformed/);
});

test('rejects broken pagination and duplicate cards instead of dropping cards', async () => {
  await assert.rejects(listReady(opts(async () => response([card('JUL-1')], { hasNextPage: true, endCursor: null }))), /pagination/);
  await assert.rejects(listReady(opts(async () => response([card('JUL-1')], { hasNextPage: true, endCursor: 'same' }))), /pagination|duplicate/);
});

test('Start lookup is a fresh read and rejects non-Ready or missing cards', async () => {
  assert.equal((await getReadyCard('JUL-1', opts(async () => response([card('JUL-1')]))))?.title, 'Title JUL-1');
  assert.equal(await getReadyCard('JUL-2', opts(async () => response([card('JUL-1')]))), null);
});

const project = (name = 'recipes', labels: Array<{ name: string; parent: { name: string } | null }> = [{ name: 'julia-next', parent: { name: 'Repo' } }]) => ({
  name, labels: { nodes: labels },
});
const full = (overrides: Record<string, unknown> = {}) => ({
  id: 'uuid', identifier: 'JUL-419', title: 'Start on the Run view', description: 'The card body',
  url: 'https://linear.app/julia-next/issue/JUL-419/start', createdAt: '2026-11-27T00:00:00Z',
  state: { name: 'Ready' }, team: { name: 'Julia-next' }, project: project(),
  attachments: attachmentsOf([]), ...overrides,
});
const issue = (node: unknown) => opts(async () => Response.json({ data: { issue: node } }));
// What Linear really attaches to a card (read from the API on 3 December 2026, trimmed to the
// fields Start looks at): a GitHub pull request with its status in `metadata`.
const attached = (pullRequest: number, status: string) => ({
  sourceType: 'github',
  url: `https://github.com/toddwyder/recipes/pull/${pullRequest}`,
  metadata: { number: pullRequest, repoLogin: 'toddwyder', repoName: 'recipes', status },
});
const attachmentsOf = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
const refusedAsUnexpected = (error: unknown): boolean => error instanceof Error && error.message.includes('unexpected card');

test('the card Start hands the session carries its title, body, address and the repo its project names', async () => {
  let asked: { variables: { id?: string }; query: string } | undefined;
  const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
    asked = JSON.parse(String(init?.body));
    return Response.json({ data: { issue: full() } });
  };
  const read = await getCard('JUL-419', { apiKey: 'test-secret', fetchImpl });
  assert.equal(asked?.variables.id, 'JUL-419');
  assert.match(String(asked?.query), /description/);
  assert.ok(String(asked?.query).includes('attachments(first: 100)'), 'the query asks Linear for the card attachments');
  assert.deepEqual(read, {
    id: 'uuid', identifier: 'JUL-419', title: 'Start on the Run view',
    description: 'The card body', url: 'https://linear.app/julia-next/issue/JUL-419/start',
    repo: 'julia-next', project: 'recipes', pullRequest: null,
  });
  assert.equal((await getCard('JUL-419', issue(full({ description: null })))).description, '');
});

test('a card whose project names no single repo reads back with no repo, so Start can refuse it', async () => {
  const repoOf = async (node: unknown) => (await getCard('JUL-419', issue(node))).repo;
  assert.equal(await repoOf(full()), 'julia-next');
  // A label from any other group is not the repo label, however it is spelled.
  assert.equal(await repoOf(full({ project: project('recipes', [{ name: 'future', parent: { name: 'Area' } }]) })), null);
  assert.equal(await repoOf(full({ project: project('recipes', []) })), null);
  assert.equal(await repoOf(full({ project: null })), null);
  assert.equal(await repoOf(full({ project: { name: 'recipes', labels: { nodes: [{ name: 'julia-next', parent: null }] } } })), null);
  // Two repo labels, or a project Linear cannot describe, is a card nothing can route.
  await assert.rejects(repoOf(full({ project: project('recipes', [
    { name: 'julia-next', parent: { name: 'Repo' } }, { name: 'card-machine', parent: { name: 'Repo' } },
  ]) })), refusedAsUnexpected);
  await assert.rejects(repoOf(full({ project: { name: 'recipes' } })), refusedAsUnexpected);
  await assert.rejects(repoOf(full({ project: { labels: { nodes: [] } } })), refusedAsUnexpected);
});

test('a card that is not Ready or not Julia-next is refused rather than started', async () => {
  await assert.rejects(getCard('JUL-419', issue(full({ state: { name: 'In Progress' } }))), /not Ready/);
  await assert.rejects(getCard('JUL-419', issue(full({ team: { name: 'Other' } }))), /not Ready/);
  await assert.rejects(getCard('JUL-419', issue(null)), /unexpected card/);
  await assert.rejects(getCard('JUL-419', issue(full({ identifier: 'JUL-1' }))), /unexpected card/);
  await assert.rejects(getCard('JUL-419', issue(full({ url: 'http://elsewhere' }))), /unexpected card/);
  await assert.rejects(getCard('JUL-419', { apiKey: '' }), /LINEAR_API_KEY/);
});

// JUL-439: a card that already has an open pull request runs on that pull request from Build to
// merge, so Start reads the address off the card's Linear attachments and hands it to the run.
test('Start hands the run the one open pull request Linear attaches to the card', async () => {
  const open = full({ attachments: attachmentsOf([attached(744, 'open'), attached(743, 'merged')]) });
  assert.equal((await getCard('JUL-419', issue(open))).pullRequest, 'https://github.com/toddwyder/recipes/pull/744');
});

test('a card whose attached pull requests are merged or closed reads back with no pull request', async () => {
  const done = full({ attachments: attachmentsOf([attached(743, 'merged'), attached(461, 'closed')]) });
  assert.equal((await getCard('JUL-419', issue(done))).pullRequest, null);
  const uploaded = full({ attachments: attachmentsOf([{ sourceType: 'oauthClient', url: 'https://uploads.linear.app/a/b/c', metadata: {} }]) });
  assert.equal((await getCard('JUL-419', issue(uploaded))).pullRequest, null);
});

test('two open pull requests on one card are refused rather than guessed between', async () => {
  const twice = full({ attachments: attachmentsOf([attached(744, 'open'), attached(700, 'open')]) });
  const refusal = await getCard('JUL-419', issue(twice)).catch(error => error);
  assert.ok(refusal instanceof Error);
  assert.equal(
    refusal.message,
    'Linear returned an unexpected card. It attaches 2 open pull requests: '
      + 'https://github.com/toddwyder/recipes/pull/744, https://github.com/toddwyder/recipes/pull/700.',
  );
});
