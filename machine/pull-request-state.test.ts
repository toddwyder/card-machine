import test from 'node:test';
import assert from 'node:assert/strict';

import { findBuildPullRequest, readPullRequestState } from './pull-request-state.ts';

test('findBuildPullRequest looks up the open PR on the worktree branch from GitHub', async () => {
  const calls: string[][] = [];
  const url = await findBuildPullRequest({
    cardIdentifier: 'JUL-434',
    worktreePath: '/tmp/wt',
    runGit: async () => 'fix/jul-434-run-stops-on-work\n',
    runGh: async args => {
      calls.push(args);
      return JSON.stringify([{ url: 'https://github.com/toddwyder/card-machine/pull/88', headRefName: 'fix/jul-434-run-stops-on-work' }]);
    },
  });
  assert.equal(url, 'https://github.com/toddwyder/card-machine/pull/88');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['pr', 'list', '--head', 'fix/jul-434-run-stops-on-work', '--state', 'open', '--json', 'url,headRefName']);
});

test('findBuildPullRequest falls back to matching the card identifier among open PR branches when worktree is detached', async () => {
  const url = await findBuildPullRequest({
    cardIdentifier: 'JUL-434',
    worktreePath: '/tmp/wt',
    runGit: async () => '\n',
    runGh: async () => JSON.stringify([
      { url: 'https://github.com/toddwyder/card-machine/pull/80', headRefName: 'fix/jul-400-other' },
      { url: 'https://github.com/toddwyder/card-machine/pull/88', headRefName: 'fix/jul-434-run-stops-on-work' },
    ]),
  });
  assert.equal(url, 'https://github.com/toddwyder/card-machine/pull/88');
});

test('readPullRequestState reads merge and verdict check conclusion from GitHub', async () => {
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
});
