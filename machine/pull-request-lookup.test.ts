import test from 'node:test';
import assert from 'node:assert/strict';

import { findCardsPullRequest } from './pull-request-lookup.ts';

// JUL-439. Linear's attachments are the source of truth for which pull request a card runs on;
// GitHub on the worktree branch is only the fallback for a pull request opened seconds ago.
const pr744 = 'https://github.com/toddwyder/recipes/pull/744';
const pr700 = 'https://github.com/toddwyder/recipes/pull/700';
const prBlank = 'https://github.com/toddwyder/recipes/pull/1';

test('one open pull request attached in Linear wins over the branch lookup', async () => {
  let branchLookups = 0;
  const url = await findCardsPullRequest({
    identifier: 'JUL-438',
    worktreePath: '/tmp/wt',
    openPullRequests: async () => [pr744],
    findOnBranch: async () => {
      branchLookups += 1;
      return prBlank;
    },
  });
  assert.equal(url, pr744);
  assert.equal(branchLookups, 0, 'the branch lookup is the fallback, not the source of truth');
});

test('no open pull request in Linear falls back to the branch checked out in the run worktree', async () => {
  const asked: Array<{ worktreePath?: string; env?: NodeJS.ProcessEnv }> = [];
  const url = await findCardsPullRequest({
    identifier: 'JUL-438',
    worktreePath: '/tmp/wt',
    githubEnv: { GH_TOKEN: 'machine' },
    openPullRequests: async () => [],
    findOnBranch: async input => {
      asked.push(input);
      return pr744;
    },
  });
  assert.equal(url, pr744);
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.worktreePath, '/tmp/wt');
  assert.deepEqual(asked[0]?.env, { GH_TOKEN: 'machine' });
});

test('neither Linear nor the branch names a pull request, so the card has none', async () => {
  assert.equal(
    await findCardsPullRequest({
      identifier: 'JUL-438',
      worktreePath: '/tmp/wt',
      openPullRequests: async () => [],
      findOnBranch: async () => null,
    }),
    null,
  );
});

test('two open pull requests in Linear stop the run instead of picking one', async () => {
  let branchLookups = 0;
  await assert.rejects(
    () => findCardsPullRequest({
      identifier: 'JUL-438',
      worktreePath: '/tmp/wt',
      openPullRequests: async () => [pr744, pr700],
      findOnBranch: async () => {
        branchLookups += 1;
        return prBlank;
      },
    }),
    (error: unknown) => error instanceof Error
      && error.message === `JUL-438 has 2 open pull requests attached in Linear (${pr744}, ${pr700}); the machine will not pick one.`,
  );
  assert.equal(branchLookups, 0);
});

test('the card identifier reaches Linear and the worktree reaches GitHub', async () => {
  const identifiers: string[] = [];
  await findCardsPullRequest({
    identifier: 'JUL-438',
    worktreePath: '/tmp/wt',
    openPullRequests: async identifier => {
      identifiers.push(identifier);
      return [];
    },
    findOnBranch: async () => null,
  });
  assert.deepEqual(identifiers, ['JUL-438']);
});
