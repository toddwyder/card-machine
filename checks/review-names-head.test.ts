import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';

import { parseReview, reviewNamesHead } from './review-names-head.ts';
import type { ReviewRecord } from './review-names-head.ts';

const cli = join(import.meta.dirname, 'review-names-head.ts');
const HEAD = '385d1fb9a3f0dce70ede6c4bf565c5a03c3cbc50';
const OLD = 'a11b29e4217c451c11c9a443cd971a39cf0a48fb';

const AUTHOR = 'author';

const review = (login: string, commitId: string, state: ReviewRecord['state'] = 'COMMENTED'): ReviewRecord => ({ login, commitId, state });

test('three reviewers who read an older commit all fail as stale', () => {
  const verdict = reviewNamesHead(HEAD, [review('a', OLD), review('b', OLD), review('c', OLD)], AUTHOR);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reviewers.filter((reader) => !reader.current).length, 3);
  assert.equal(verdict.lines.length, 3);
  for (const login of ['a', 'b', 'c']) assert.ok(verdict.lines.some((line) => line.startsWith(`${login} read ${OLD}`)));
});

test('all reviewers at the head pass', () => {
  const verdict = reviewNamesHead(HEAD, [review('a', HEAD), review('b', HEAD, 'APPROVED'), review('c', HEAD)], AUTHOR);
  assert.equal(verdict.ok, true);
});

test('no reviews fails with its own reason', () => {
  const verdict = reviewNamesHead(HEAD, [], AUTHOR);
  assert.equal(verdict.ok, false);
  assert.equal(!verdict.ok && verdict.reason, 'no-reviews');
});

test('one stale and one current reviewer fails and names the stale one', () => {
  const verdict = reviewNamesHead(HEAD, [review('a', HEAD), review('b', OLD)], AUTHOR);
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.reviewers.filter((reader) => !reader.current).map((reader) => reader.login), ['b']);
});

test('a reviewer who re-reviewed at the head after a stale review passes', () => {
  assert.equal(reviewNamesHead(HEAD, [review('a', OLD), review('a', HEAD)], AUTHOR).ok, true);
});

test('a later stale review replaces an earlier current one', () => {
  assert.equal(reviewNamesHead(HEAD, [review('a', HEAD), review('a', OLD)], AUTHOR).ok, false);
});

test('dismissed and pending reviews are ignored', () => {
  assert.equal(reviewNamesHead(HEAD, [review('a', HEAD), review('b', OLD, 'DISMISSED'), review('c', OLD, 'PENDING')], AUTHOR).ok, true);
  const only = reviewNamesHead(HEAD, [review('b', HEAD, 'DISMISSED'), review('c', HEAD, 'PENDING')], AUTHOR);
  assert.equal(!only.ok && only.reason, 'no-reviews');
});

test("the author's own review is ignored and the line says how many", () => {
  const verdict = reviewNamesHead(HEAD, [review(AUTHOR, HEAD)], AUTHOR);
  assert.equal(verdict.ok, false);
  assert.equal(!verdict.ok && verdict.reason, 'no-reviews');
  assert.deepEqual(verdict.lines, [`no review of head ${HEAD} by anyone but the author (${AUTHOR}): 1 review by the author ignored`]);
});

test('the author plus a second reviewer at the head passes and lists only the second', () => {
  const verdict = reviewNamesHead(HEAD, [review(AUTHOR, HEAD), review('b', HEAD)], AUTHOR);
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.reviewers.map((reader) => reader.login), ['b']);
});

test('the author at the head does not cover another reviewer who is stale', () => {
  const verdict = reviewNamesHead(HEAD, [review(AUTHOR, HEAD), review('b', OLD)], AUTHOR);
  assert.equal(verdict.ok, false);
  assert.equal(!verdict.ok && verdict.reason, 'stale');
});

test('a short sha never matches', () => {
  assert.equal(reviewNamesHead(HEAD, [review('a', HEAD.slice(0, 7))], AUTHOR).ok, false);
});

test('an unknown review state is an error, not a pass', () => {
  assert.throws(() => parseReview({ user: { login: 'a' }, commit_id: HEAD, state: 'WAVED' }));
  assert.deepEqual(parseReview({ user: { login: 'a' }, commit_id: HEAD, state: 'APPROVED' }), review('a', HEAD, 'APPROVED'));
});

const run = (...args: string[]) => spawnSync('node', [cli, ...args], { encoding: 'utf8' });

test('with shas given the check exits 0 when every reviewer read the head', () => {
  assert.equal(run('--head', HEAD, '--reviewed', HEAD, '--reviewed', HEAD).status, 0);
});

test('with shas given the check exits 1 and names each stale reviewer', () => {
  const result = run('--head', HEAD, '--reviewed', OLD, '--reviewed', HEAD);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('reviewer-1 read'));
});

test('with shas given the check exits 2 on bad arguments', () => {
  assert.equal(run().status, 2);
  assert.equal(run('--reviewed', HEAD).status, 2);
  assert.equal(run('--repo', 'o/n').status, 2);
  assert.equal(run('--head', HEAD, '--pr', '3').status, 2);
});
