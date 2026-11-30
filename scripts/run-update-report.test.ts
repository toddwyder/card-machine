import assert from 'node:assert/strict';
import test from 'node:test';

import { runAllUpdateReports, tokenForRepo } from './run-update-report.ts';

const APP_TOKEN = 'app-token';
const GH_TOKEN = 'gh-token';

test('the app token covers the repositories Julia Runner is installed on, and home uses gh', () => {
  assert.equal(tokenForRepo('julia-next', APP_TOKEN, GH_TOKEN), APP_TOKEN);
  assert.equal(tokenForRepo('card-machine', APP_TOKEN, GH_TOKEN), APP_TOKEN);
  assert.equal(tokenForRepo('home', APP_TOKEN, GH_TOKEN), GH_TOKEN);
});

test('every watched repository is asked for its update pull requests with the right token', async () => {
  const seen: Array<{ repo: string; token: string }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    const match = target.match(/\/repos\/toddwyder\/([^/?]+)\/pulls/);
    if (match) {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ repo: match[1], token: String(headers.Authorization) });
      return { ok: true, status: 200, text: async () => JSON.stringify([]) } as Response;
    }
    throw new Error(`Unexpected fetch in test: ${target}`);
  }) as typeof fetch;

  const results = await runAllUpdateReports({
    fetchImpl,
    installationToken: APP_TOKEN,
    ghToken: GH_TOKEN,
    statePath: '/tmp/run-update-report-test.json',
    releaseFetcher: async () => [],
  });

  assert.deepEqual(results, []);
  assert.deepEqual(seen.map(entry => entry.repo), ['home', 'card-machine', 'julia-next']);
  assert.deepEqual(seen.map(entry => entry.token), [
    `Bearer ${GH_TOKEN}`,
    `Bearer ${APP_TOKEN}`,
    `Bearer ${APP_TOKEN}`,
  ]);
});
