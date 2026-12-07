import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { machineAppCredentials, revertWithToken } from './revert.ts';

const temporary: string[] = [];
function scratch(): string {
  const path = mkdtempSync(join(tmpdir(), 'revert-'));
  temporary.push(path);
  return path;
}
after(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

const MERGE = 'a'.repeat(40);
const REVERT_URL = 'https://github.com/toddwyder/card-machine/pull/151';

interface Call {
  url: string;
  method: string;
  body: string;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

// A transport that answers the three requests the revert makes: the commit's pull requests, the
// pull request itself when the run recorded one, and the GraphQL mutation.
function transport(options: {
  associated?: unknown[];
  pull?: unknown;
  graphql?: { status?: number; body: unknown };
  onCall?: (call: Call) => void;
}): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : '';
    options.onCall?.({ url, method, body });
    if (url.endsWith('/graphql')) return json(options.graphql?.body ?? {}, options.graphql?.status ?? 200);
    if (url.includes(`/commits/${MERGE}/pulls`)) return json(options.associated ?? []);
    if (url.includes('/pulls/')) return json(options.pull ?? {}, options.pull ? 200 : 404);
    return json({ message: 'not found' }, 404);
  };
}

describe('reverting a merge', () => {
  it('reverts the merged pull request the commit belongs to', async () => {
    const calls: Call[] = [];
    const answer = transport({
      associated: [{ merged_at: '2026-12-07T21:00:00Z', node_id: 'PR_node_140' }],
      graphql: { body: { data: { revertPullRequest: { pullRequest: { url: REVERT_URL } } } } },
      onCall: call => calls.push(call),
    });

    const result = await revertWithToken(
      { repo: 'card-machine', mergeSha: MERGE, mergePullRequest: '' },
      { token: 'installation-token', fetchImpl: answer },
    );

    assert.deepEqual(result, { pullRequest: REVERT_URL });
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.includes(`/repos/toddwyder/card-machine/commits/${MERGE}/pulls`), calls[0].url);
    assert.ok(calls[1].url.endsWith('/graphql'), calls[1].url);
    assert.equal(calls[1].method, 'POST');
    assert.ok(calls[1].body.includes('revertPullRequest'), calls[1].body);
    assert.ok(calls[1].body.includes('PR_node_140'), calls[1].body);
  });

  it('falls back to the pull request URL the run recorded', async () => {
    const answer = transport({
      associated: [],
      pull: { node_id: 'PR_node_140' },
      graphql: { body: { data: { revertPullRequest: { pullRequest: { url: REVERT_URL } } } } },
    });
    const result = await revertWithToken(
      {
        repo: 'card-machine',
        mergeSha: MERGE,
        mergePullRequest: 'https://github.com/toddwyder/card-machine/pull/140',
      },
      { token: 'installation-token', fetchImpl: answer },
    );
    assert.equal(result.pullRequest, REVERT_URL);
  });

  it('stops with the reason when GitHub refuses the revert', async () => {
    const answer = transport({
      associated: [{ merged_at: '2026-12-07T21:00:00Z', node_id: 'PR_node_140' }],
      graphql: { status: 200, body: { errors: [{ message: 'Pull request is not mergeable.' }] } },
    });
    await assert.rejects(
      () =>
        revertWithToken(
          { repo: 'card-machine', mergeSha: MERGE, mergePullRequest: '' },
          { token: 'installation-token', fetchImpl: answer },
        ),
      (error: Error) => error.message.includes('could not be made') && error.message.includes('not mergeable'),
    );
  });

  it('stops when no merged pull request is known for the commit', async () => {
    const answer = transport({ associated: [] });
    await assert.rejects(
      () =>
        revertWithToken(
          { repo: 'card-machine', mergeSha: MERGE, mergePullRequest: '' },
          { token: 'installation-token', fetchImpl: answer },
        ),
      (error: Error) => error.message.includes('knows no merged pull request'),
    );
  });
});

describe('the machine’s App key', () => {
  it('reads the systemd credential when the environment carries none', () => {
    const root = scratch();
    writeFileSync(join(root, 'github-app-key'), 'credential-pem\n');
    const credentials = machineAppCredentials({ CREDENTIALS_DIRECTORY: root, GITHUB_APP_ID: '6003075' });
    assert.equal(credentials.privateKeyPem, 'credential-pem');
    assert.equal(credentials.appId, 6003075);
  });

  it('says which key is missing', () => {
    assert.throws(
      () => machineAppCredentials({}),
      (error: Error) => error.message.includes('github-app-key') && error.message.includes('GITHUB_APP_PRIVATE_KEY'),
    );
  });
});
