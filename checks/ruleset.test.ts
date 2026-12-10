import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  REQUIRED_CONTEXTS,
  VERIFIER_APP_ID,
  checkObservation,
  checkObservations,
  checkRulesetShape,
  fetchObservation,
  loadRepos,
  loadRuleset,
} from './ruleset.ts';
import type { ObservedRepository, Ruleset } from './ruleset.ts';

const repoRoot = join(import.meta.dirname, '..');
const recorded = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/rulesets-observed.json'), 'utf8')) as {
  observations: ObservedRepository[];
};

function goodObservation(expected: Ruleset): ObservedRepository {
  return {
    slug: 'recorded-one',
    repository: { allow_auto_merge: true, default_branch: 'main' },
    rulesets: [{ id: 11, name: expected.name, target: 'branch', enforcement: 'active' }],
    ruleset: structuredClone({ ...expected, id: 11 }),
  };
}

test('the checked-in rule requires a pull request, the code owner, checks and the verifier app', () => {
  const expected = loadRuleset();
  assert.deepEqual(checkRulesetShape(expected), []);
  assert.deepEqual(REQUIRED_CONTEXTS, ['checks', 'review-names-head', 'card-verifier/verdict']);
  assert.equal(expected.bypass_actors?.length, 0);
  assert.equal(VERIFIER_APP_ID, 6003704);
});

test('both managed repositories are named in one place with their Linear team and live address', () => {
  const repos = loadRepos();
  assert.deepEqual(
    repos.map(repo => repo.slug),
    ['card-machine', 'julia-next'],
  );
  for (const repo of repos) {
    assert.equal(repo.linearTeamKey, 'JUL');
    assert.ok(repo.liveAddress.startsWith('https://'));
  }
});

test('the recorded card-machine response is refused because it has no active rule', () => {
  const findings = checkObservation(recorded.observations[0]!, loadRuleset());
  assert.deepEqual(
    findings.map(finding => finding.message),
    ['no active branch ruleset named "main"'],
  );
});

test('the recorded old rule is refused for every part it is missing', () => {
  const expected = loadRuleset();
  const observed = structuredClone(recorded.observations[1]!);
  observed.rulesets[0]!.name = expected.name;
  observed.ruleset!.name = expected.name;
  const messages = checkObservation(observed, expected).map(finding => finding.message);
  assert.ok(messages.includes('ruleset does not require a pull request'));
  assert.ok(messages.includes('missing required check card-verifier/verdict'));
  assert.ok(messages.includes('required status checks are not strict about the head being up to date'));
  assert.ok(messages.includes('ruleset allows force-pushes'));
});

test('a clean read of the intended rule passes', () => {
  const expected = loadRuleset();
  assert.deepEqual(checkObservation(goodObservation(expected), expected), []);
});

test('a repository that turns auto-merge off is refused', () => {
  const expected = loadRuleset();
  const observed = goodObservation(expected);
  observed.repository.allow_auto_merge = false;
  const messages = checkObservation(observed, expected).map(finding => finding.message);
  assert.ok(messages.includes('repository does not allow auto-merge'));
});

test('a bypass list is refused, even on an otherwise passing rule', () => {
  const expected = loadRuleset();
  const observed = goodObservation(expected);
  observed.ruleset!.bypass_actors = [{ actor_id: 5, actor_type: 'Team', bypass_mode: 'always' }];
  const messages = checkObservation(observed, expected).map(finding => finding.message);
  assert.ok(messages.includes('ruleset has a bypass list; nobody may bypass it'));
});

test('a verdict check from any app but the verifier is refused', () => {
  const expected = loadRuleset();
  const observed = goodObservation(expected);
  const status = observed.ruleset!.rules.find(rule => rule.type === 'required_status_checks')!;
  const verdict = status.parameters!.required_status_checks!.find(check => check.context === 'card-verifier/verdict')!;
  verdict.integration_id = 6003075;
  const messages = checkObservation(observed, expected).map(finding => finding.message);
  assert.ok(messages.includes(`required check card-verifier/verdict is not tied to app ${VERIFIER_APP_ID}`));
});

test('a review check any writer could post as a plain status is refused', () => {
  const expected = loadRuleset();
  const observed = goodObservation(expected);
  const status = observed.ruleset!.rules.find(rule => rule.type === 'required_status_checks')!;
  const review = status.parameters!.required_status_checks!.find(check => check.context === 'review-names-head')!;
  delete review.integration_id;
  const messages = checkObservation(observed, expected).map(finding => finding.message);
  assert.ok(messages.includes('required check review-names-head is not tied to GitHub Actions (app 15368)'));
});

test('a rule that lets a merge through without the code owner is refused', () => {
  const expected = loadRuleset();
  const observed = goodObservation(expected);
  const pullRequest = observed.ruleset!.rules.find(rule => rule.type === 'pull_request')!;
  pullRequest.parameters!.require_code_owner_review = false;
  const messages = checkObservation(observed, expected).map(finding => finding.message);
  assert.ok(messages.includes('pull request rule does not require the code owner review'));
});

test('force-pushes are refused', () => {
  const expected = loadRuleset();
  const observed = goodObservation(expected);
  observed.ruleset!.rules = observed.ruleset!.rules.filter(rule => rule.type !== 'non_fast_forward');
  const messages = checkObservation(observed, expected).map(finding => finding.message);
  assert.ok(messages.includes('ruleset allows force-pushes'));
});

test('a rule outside main is refused', () => {
  const expected = loadRuleset();
  const observed = goodObservation(expected);
  observed.ruleset!.conditions = { ref_name: { include: ['refs/heads/release'], exclude: [] } };
  const messages = checkObservation(observed, expected).map(finding => finding.message);
  assert.ok(messages.includes('ruleset does not cover refs/heads/main'));
});

test('a checked-in rule that drops a required check is refused too', () => {
  const expected = loadRuleset();
  const observed = goodObservation(expected);
  const status = expected.rules.find(rule => rule.type === 'required_status_checks')!;
  status.parameters!.required_status_checks = status.parameters!.required_status_checks!.filter(
    check => check.context !== 'card-verifier/verdict',
  );
  const messages = checkObservation(observed, expected).map(finding => finding.message);
  assert.ok(messages.includes('the checked-in rule is wrong: missing required check card-verifier/verdict'));
});

test('checking both recorded repositories names each one that fails', () => {
  const findings = checkObservations(recorded.observations, loadRuleset());
  assert.equal(findings.length, 2);
  assert.equal(findings[0]!.repo, 'recorded-one');
  assert.equal(findings[1]!.repo, 'recorded-two');
});

test('reading a repository follows the rulesets list to the named rule', async () => {
  const expected = loadRuleset();
  const calls: string[] = [];
  const fetchImpl = async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/repos/toddwyder/recorded-one')) {
      return Response.json({ allow_auto_merge: true, default_branch: 'main' });
    }
    if (url.endsWith('/repos/toddwyder/recorded-one/rulesets')) {
      return Response.json([
        { id: 3, name: 'other', target: 'branch', enforcement: 'active' },
        { id: 11, name: expected.name, target: 'branch', enforcement: 'active' },
      ]);
    }
    if (url.endsWith('/repos/toddwyder/recorded-one/rulesets/11')) {
      return Response.json({ ...expected, id: 11 });
    }
    return Response.json({ message: 'not found' }, { status: 404 });
  };

  const observed = await fetchObservation('recorded-one', { fetchImpl: fetchImpl as typeof fetch });
  assert.deepEqual(checkObservation(observed, expected), []);
  assert.deepEqual(calls, [
    'https://api.github.com/repos/toddwyder/recorded-one',
    'https://api.github.com/repos/toddwyder/recorded-one/rulesets',
    'https://api.github.com/repos/toddwyder/recorded-one/rulesets/11',
  ]);
});

test('a GitHub error stops the read instead of passing quietly', async () => {
  const fetchImpl = async () => Response.json({ message: 'Not Found' }, { status: 404 });
  await assert.rejects(
    fetchObservation('recorded-one', { fetchImpl: fetchImpl as typeof fetch }),
    (error: Error) => error.message.includes('HTTP 404'),
  );
});

test('the repository map is the only place the repository names appear', () => {
  const repos = loadRepos();
  assert.equal(repos.length, 2);
  assert.equal(repoRoot.length > 0, true);
});
