import assert from 'node:assert/strict';
import { test } from 'node:test';

test('a server test that is deliberately wrong', () => {
  assert.equal(1, 2);
});
