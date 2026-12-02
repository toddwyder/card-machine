import test from 'node:test';
import assert from 'node:assert/strict';

import { findBuildPullRequest, readPullRequestState } from './pull-request-state.ts';

test('findBuildPullRequest looks up the open PR on the exact worktree branch from GitHub', async () => {
  const calls: string[][] = [];
  const url = await findBuildPullRequest({
    worktreePath: '/tmp/wt',
    runGit: async () => 'fix/jul-434-run-stops-on-work\n',
    runGh: async args => {
      calls.push(args);
      return JSON.stringify([
        { url: 'https://github.com/toddwyder/card-machine/pull/89', headRefName: 'fix/jul-434-run-stops-on-work-extra' },
        { url: 'https://github.com/toddwyder/card-machine/pull/88', headRefName: 'fix/jul-434-run-stops-on-work' },
      ]);
    },
  });
  assert.equal(url, 'https://github.com/toddwyder/card-machine/pull/88');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['pr', 'list', '--head', 'fix/jul-434-run-stops-on-work', '--state', 'open', '--json', 'url,headRefName']);
});

test('findBuildPullRequest returns null without querying GitHub when worktree is absent, detached, or on main', async () => {
  let ghCalls = 0;
  const runGh = async () => {
    ghCalls += 1;
    return '[]';
  };
  assert.equal(await findBuildPullRequest({ runGh }), null);
  assert.equal(await findBuildPullRequest({ worktreePath: '/tmp/wt', runGit: async () => '\n', runGh }), null);
  assert.equal(await findBuildPullRequest({ worktreePath: '/tmp/wt', runGit: async () => 'main\n', runGh }), null);
  assert.equal(ghCalls, 0);
});

test('findBuildPullRequest returns null when the checkout branch has no open PR (never matches another branch by substring)', async () => {
  const url = await findBuildPullRequest({
    worktreePath: '/tmp/wt',
    runGit: async () => 'fix/jul-43\n',
    runGh: async () => JSON.stringify([
      { url: 'https://github.com/toddwyder/card-machine/pull/88', headRefName: 'fix/jul-434-run-stops-on-work' },
    ]),
  });
  assert.equal(url, null);
});

test('findBuildPullRequest throws when GitHub cannot be reached instead of returning null', async () => {
  await assert.rejects(
    () => findBuildPullRequest({
      worktreePath: '/tmp/wt',
      runGit: async () => 'fix/jul-434-run-stops-on-work\n',
      runGh: async () => {
        throw Object.assign(new Error('gh failed'), { stderr: 'HTTP 401: Bad credentials' });
      },
    }),
    (err: unknown) => {
      const msg = (err as Error).message;
      return msg.includes('GitHub pull request lookup failed') && msg.includes('HTTP 401: Bad credentials');
    },
  );
});

test('readPullRequestState reads merge and verdict check conclusion from GitHub and throws on GitHub errors', async () => {
  const state = await readPullRequestState({
    prUrl: 'https://github.com/toddwyder/card-machine/pull/88',
    verdictCheck: 'card-verifier/verdict',
    runGh: async () => JSON.stringify({
      state: 'OPEN',
      mergedAt: null,
      headRefOid: 'd06757f',
      statusCheckRollup: [{ name: 'card-verifier/verdict', conclusion: 'FAILURE' }],
    }),
  });
  assert.deepEqual(state, { merged: false, headSha: 'd06757f', verdict: 'failure' });

  await assert.rejects(
    () => readPullRequestState({
      prUrl: 'https://github.com/toddwyder/card-machine/pull/88',
      verdictCheck: 'card-verifier/verdict',
      runGh: async () => {
        throw Object.assign(new Error('gh failed'), { stderr: 'HTTP 401: Bad credentials' });
      },
    }),
    (err: unknown) => (err as Error).message.includes('GitHub pull request state lookup failed'),
  );
});
