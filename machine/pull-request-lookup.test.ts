import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cardOpenPullRequests,
  findCardsPullRequest,
  findPullRequestOnBranch,
  openPullRequestUrls,
} from './pull-request-lookup.ts';

// JUL-439. Linear's attachments are the source of truth for which pull request a card runs on;
// GitHub on the worktree branch is only the fallback for a pull request opened seconds ago.
const pr744 = 'https://github.com/toddwyder/recipes/pull/744';
const pr700 = 'https://github.com/toddwyder/recipes/pull/700';
const prBlank = 'https://github.com/toddwyder/recipes/pull/1';

// Readers fail closed with a sentence naming what they could not read; the tests match that sentence.
async function rejectsWith(run: () => Promise<unknown>, fragment: string): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    const message = String((error as Error)?.message ?? error);
    return message.includes(fragment);
  });
}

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

test('openPullRequestUrls keeps only open GitHub pull requests, in order and without duplicates', () => {
  assert.deepEqual(openPullRequestUrls([
    { sourceType: 'github', url: pr744, metadata: { status: 'open' } },
    { sourceType: 'github', url: pr700, metadata: '{"status":"open"}' },
    { sourceType: 'github', url: pr744, metadata: { status: 'open' } },
    { sourceType: 'github', url: 'https://github.com/toddwyder/recipes/pull/701', metadata: { status: 'merged' } },
    { sourceType: 'github', url: 'https://example.com/toddwyder/recipes/pull/702', metadata: { status: 'open' } },
    { sourceType: 'github', url: 'https://github.com/toddwyder/recipes/pull/703/', metadata: { status: 'open' } },
    { sourceType: 'slack', url: prBlank, metadata: { status: 'open' } },
    { sourceType: 'github', url: prBlank, metadata: '{not json' },
    'not an attachment',
  ]), [pr744, pr700]);
});

test('cardOpenPullRequests reads the card through the Linear SDK-shaped client', async () => {
  const asked: Array<{ identifier: string; first?: number }> = [];
  const urls = await cardOpenPullRequests('JUL-438', {
    apiKey: 'key',
    createClient: async key => {
      assert.equal(key, 'key');
      return {
        issue: async identifier => {
          asked.push({ identifier });
          return {
            identifier,
            attachments: async variables => {
              asked.push({ identifier: `first:${variables?.first}` });
              return {
                nodes: [{ sourceType: 'github', url: pr744, metadata: { status: 'open' } }],
                pageInfo: { hasNextPage: false },
              };
            },
          };
        },
      };
    },
  });
  assert.deepEqual(urls, [pr744]);
  assert.deepEqual(asked, [{ identifier: 'JUL-438' }, { identifier: 'first:100' }]);
});

test('cardOpenPullRequests refuses a missing key, another card, a missing list, and a second page', async () => {
  await rejectsWith(() => cardOpenPullRequests('JUL-438', { apiKey: '' }), 'Linear API key is required');

  await rejectsWith(
    () => cardOpenPullRequests('JUL-438', {
      apiKey: 'key',
      createClient: () => ({
        issue: async () => ({
          identifier: 'JUL-999',
          attachments: async () => ({ nodes: [], pageInfo: { hasNextPage: false } }),
        }),
      }),
    }),
    'Linear returned card JUL-999 when asked for JUL-438',
  );
  await rejectsWith(
    () => cardOpenPullRequests('JUL-438', {
      apiKey: 'key',
      createClient: () => ({
        issue: async () => ({ identifier: 'JUL-438', attachments: async () => ({}) }),
      }),
    }),
    'carries no attachment list',
  );
  await rejectsWith(
    () => cardOpenPullRequests('JUL-438', {
      apiKey: 'key',
      createClient: () => ({
        issue: async () => ({
          identifier: 'JUL-438',
          attachments: async () => ({ nodes: [], pageInfo: { hasNextPage: true } }),
        }),
      }),
    }),
    'has more attachments than one Linear page holds',
  );
});

test('findPullRequestOnBranch asks gh for the exact checkout branch and matches it exactly', async () => {
  const gitCalls: Array<{ args: string[]; cwd?: string }> = [];
  const ghCalls: Array<{ args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }> = [];
  const url = await findPullRequestOnBranch({
    worktreePath: '/tmp/wt',
    env: { GH_TOKEN: 'machine' },
    runGit: async (args, options) => {
      gitCalls.push({ args, cwd: options.cwd });
      return 'jul-438-photo-grid\n';
    },
    runGh: async (args, options) => {
      ghCalls.push({ args, cwd: options.cwd, env: options.env });
      return JSON.stringify([
        { url: prBlank, headRefName: 'jul-438-photo-grid-extra' },
        { url: pr744, headRefName: 'jul-438-photo-grid' },
      ]);
    },
  });
  assert.equal(url, pr744);
  assert.deepEqual(gitCalls, [{ args: ['branch', '--show-current'], cwd: '/tmp/wt' }]);
  assert.deepEqual(ghCalls, [{
    args: ['pr', 'list', '--head', 'jul-438-photo-grid', '--state', 'open', '--limit', '100', '--json', 'url,headRefName'],
    cwd: '/tmp/wt',
    env: { GH_TOKEN: 'machine' },
  }]);
});

test('findPullRequestOnBranch has no pull request for main, HEAD, no worktree, an empty list or unreadable replies', async () => {
  assert.equal(await findPullRequestOnBranch({ worktreePath: undefined }), null);
  for (const branch of ['main', 'HEAD', '']) {
    assert.equal(
      await findPullRequestOnBranch({
        worktreePath: '/tmp/wt',
        runGit: async () => branch,
        runGh: async () => {
          throw new Error('gh should not be asked on a branch with no pull request');
        },
      }),
      null,
    );
  }
  assert.equal(await findPullRequestOnBranch({ worktreePath: '/tmp/wt', runGit: async () => 'jul-438', runGh: async () => '[]' }), null);
  await rejectsWith(
    () => findPullRequestOnBranch({ worktreePath: '/tmp/wt', runGit: async () => 'jul-438', runGh: async () => '{}' }),
    'returned no pull request list',
  );
  await rejectsWith(
    () => findPullRequestOnBranch({ worktreePath: '/tmp/wt', runGit: async () => 'jul-438', runGh: async () => 'not json' }),
    'GitHub pull request lookup returned invalid JSON:',
  );
});

test('findPullRequestOnBranch names the git and gh failures it cannot read past', async () => {
  await rejectsWith(
    () => findPullRequestOnBranch({
      worktreePath: '/tmp/wt',
      runGit: async () => {
        throw Object.assign(new Error('git failed'), { stderr: 'fatal: not a git repository' });
      },
    }),
    'Could not read checkout branch for pull request lookup: fatal: not a git repository',
  );
  await rejectsWith(
    () => findPullRequestOnBranch({
      worktreePath: '/tmp/wt',
      runGit: async () => 'jul-438',
      runGh: async () => {
        throw Object.assign(new Error('gh failed'), { stderr: 'gh: not logged in' });
      },
    }),
    'GitHub pull request lookup failed: gh: not logged in',
  );
});

test('cardOpenPullRequests refuses unknown pagination state and propagates SDK failures', async () => {
  await rejectsWith(() => cardOpenPullRequests('JUL-438', {
    apiKey: 'key',
    createClient: () => ({ issue: async () => ({
      identifier: 'JUL-438',
      attachments: async () => ({ nodes: [], pageInfo: {} }),
    }) }),
  }), 'pagination state');
  await rejectsWith(() => cardOpenPullRequests('JUL-438', {
    apiKey: 'key',
    createClient: () => ({ issue: async () => { throw new Error('SDK unavailable'); } }),
  }), 'SDK unavailable');
});

test('findPullRequestOnBranch refuses ambiguous and truncated branch results', async () => {
  for (const [entries, message] of [
    [[{ url: pr744, headRefName: 'jul-438' }, { url: pr700, headRefName: 'jul-438' }], '2 open pull requests'],
    [Array.from({ length: 100 }, () => ({ url: pr744, headRefName: 'jul-438' })), 'may be truncated'],
  ] as const) {
    await rejectsWith(() => findPullRequestOnBranch({
      worktreePath: '/tmp/wt',
      runGit: async () => 'jul-438',
      runGh: async () => JSON.stringify(entries),
    }), message);
  }
});

test('findPullRequestOnBranch refuses malformed entries instead of treating them as absent', async () => {
  for (const entries of [[null], [{ headRefName: 'jul-438' }], [{ url: 'https://example.com/pull/1', headRefName: 'jul-438' }]]) {
    await rejectsWith(() => findPullRequestOnBranch({
      worktreePath: '/tmp/wt',
      runGit: async () => 'jul-438',
      runGh: async () => JSON.stringify(entries),
    }), 'invalid pull request entry');
  }
});

test('a failed Linear lookup never falls back to a different GitHub pull request', async () => {
  let fallbackCalls = 0;
  await rejectsWith(() => findCardsPullRequest({
    identifier: 'JUL-438',
    worktreePath: '/tmp/wt',
    openPullRequests: async () => { throw new Error('Linear unavailable'); },
    findOnBranch: async () => { fallbackCalls += 1; return pr744; },
  }), 'Linear unavailable');
  assert.equal(fallbackCalls, 0);
});
