import assert from 'node:assert/strict';
import test from 'node:test';
import { ProxyTokens } from './proxy-tokens.ts';

test('a minted token names its unit and is accepted', () => {
  const tokens = new ProxyTokens();
  const minted = tokens.mint('card-run-1-owner-1');
  assert.equal(minted.unit, 'card-run-1-owner-1');
  assert.ok(minted.token.startsWith('card-'));
  assert.equal(tokens.check(minted.token)?.unit, 'card-run-1-owner-1');
});

test('an unknown token is refused', () => {
  const tokens = new ProxyTokens();
  assert.equal(tokens.check('card-not-minted'), null);
});

test('a token past its expiry is refused and forgotten', () => {
  const tokens = new ProxyTokens();
  const minted = tokens.mint('card-run-1-root', 1_000, 0);
  assert.equal(tokens.check(minted.token, 999)?.unit, 'card-run-1-root');
  assert.equal(tokens.check(minted.token, 1_000), null);
  assert.equal(tokens.size, 0);
});

test('a registered token never expires', () => {
  const tokens = new ProxyTokens();
  tokens.register('card-hand-session', 'hand-session');
  assert.equal(tokens.check('card-hand-session', Date.now() + 10 * 365 * 24 * 60 * 60 * 1000)?.unit, 'hand-session');
});

test('a revoked token is refused', () => {
  const tokens = new ProxyTokens();
  const minted = tokens.mint('card-run-1-verifier');
  assert.equal(tokens.revoke(minted.token), true);
  assert.equal(tokens.check(minted.token), null);
  assert.equal(tokens.revoke(minted.token), false);
});

test('revoking a unit takes every token the unit was given', () => {
  const tokens = new ProxyTokens();
  const first = tokens.mint('card-run-1-owner-1');
  const second = tokens.mint('card-run-1-owner-1');
  const other = tokens.mint('card-run-1-owner-2');
  assert.equal(tokens.revokeUnit('card-run-1-owner-1'), 2);
  assert.equal(tokens.check(first.token), null);
  assert.equal(tokens.check(second.token), null);
  assert.equal(tokens.check(other.token)?.unit, 'card-run-1-owner-2');
});

test('two mints never hand out the same token', () => {
  const tokens = new ProxyTokens();
  const minted = new Set(Array.from({ length: 50 }, () => tokens.mint('card-run-1-root').token));
  assert.equal(minted.size, 50);
});
