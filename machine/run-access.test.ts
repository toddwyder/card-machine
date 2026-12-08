import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  RUN_DIRECTORY_MODE,
  addRunAccess,
  directoryAccess,
  existingUsers,
  fileAccess,
  grantFileAccess,
  makeDirectory,
  roleUser,
  type RunRole,
} from './run-access.ts';

const PROVISIONED = new Set(['root', 'card-machine', 'card-root', 'card-owner', 'card-verifier', 'card-janitor', 'card-seat']);

test('a role names the user the host provisioned for it', () => {
  assert.equal(roleUser('root'), 'card-root');
  assert.equal(roleUser('owner'), 'card-owner');
  assert.equal(roleUser('verifier'), 'card-verifier');
  assert.equal(roleUser('janitor'), 'card-janitor');
  assert.equal(roleUser('seat'), 'card-seat');
  assert.throws(() => roleUser('runner' as RunRole), (error: Error) => error.message === '"runner" is not a run role.');
});

test('a directory grant carries both the entry and the inheritance it needs', () => {
  // The entry alone lets a unit enter the directory and still fail to make its own agent folder
  // inside it, so both forms are written in one call.
  assert.deepEqual(directoryAccess('/srv/card-runs/run', ['root', 'owner'], PROVISIONED), [
    '-m',
    'u:card-root:rwx,d:u:card-root:rwx,u:card-owner:rwx,d:u:card-owner:rwx',
    '/srv/card-runs/run',
  ]);
});

test('a grant names no user this machine does not have', () => {
  // An unprovisioned box has no card-* users, and setfacl fails on a name it cannot resolve. The
  // run then fails where the truth is: on the unit it could not start.
  assert.equal(directoryAccess('/srv/card-runs/run', ['root'], new Set(['ubuntu'])), null);
  assert.deepEqual(directoryAccess('/srv/card-runs/run', ['root', 'seat'], new Set(['card-seat'])), [
    '-m',
    'u:card-seat:rwx,d:u:card-seat:rwx',
    '/srv/card-runs/run',
  ]);
});

test('a directory grant names at least one role', () => {
  assert.throws(
    () => directoryAccess('/srv/card-runs/run', [], PROVISIONED),
    (error: Error) => error.message.includes('at least one role'),
  );
});

test('a file grant is read-only unless the unit has to write', () => {
  assert.deepEqual(fileAccess('/run/settings.json', 'root', false, PROVISIONED), ['-m', 'u:card-root:r', '/run/settings.json']);
  assert.deepEqual(fileAccess('/run/transcript.json', 'owner', true, PROVISIONED), ['-m', 'u:card-owner:rw', '/run/transcript.json']);
  assert.equal(fileAccess('/run/settings.json', 'root', false, new Set(['ubuntu'])), null);
});

test('the run directory mode leaves an inherited grant all three bits', () => {
  // An inherited entry is clamped by the creation mode: a directory made `0750` would hand every
  // role `r-x`, which is not enough for Root to write its own store.
  assert.equal(RUN_DIRECTORY_MODE, 0o770);
  assert.equal(RUN_DIRECTORY_MODE & 0o070, 0o070);
});

test('a directory is made with the mode the run needs, not the one the umask allows', () => {
  // `mkdirSync`'s mode is a request: under the umask a runner or a host normally has, `0770`
  // arrives as `0750` and every grant below it is clamped to `r-x`. The run needs its own mode.
  const root = mkdtempSync(join(tmpdir(), 'run-access-'));
  try {
    makeDirectory(join(root, 'run'), RUN_DIRECTORY_MODE);
    assert.equal(statSync(join(root, 'run')).mode & 0o777, RUN_DIRECTORY_MODE);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a grant with nothing to grant runs nothing', () => {
  const calls: string[][] = [];
  addRunAccess('/srv/card-runs/run', ['root'], args => calls.push(args), new Set(['ubuntu']));
  grantFileAccess('/run/settings.json', 'root', false, args => calls.push(args), new Set(['ubuntu']));
  assert.deepEqual(calls, []);
});

test('a grant is applied once, with the arguments it planned', () => {
  const calls: string[][] = [];
  addRunAccess('/srv/card-runs/run', ['root'], args => calls.push(args), PROVISIONED);
  grantFileAccess('/run/settings.json', 'root', false, args => calls.push(args), PROVISIONED);
  assert.deepEqual(calls, [
    ['-m', 'u:card-root:rwx,d:u:card-root:rwx', '/srv/card-runs/run'],
    ['-m', 'u:card-root:r', '/run/settings.json'],
  ]);
});

test('an unreadable password file reads as a machine with no users', () => {
  assert.deepEqual(existingUsers('/nonexistent/passwd'), new Set());
});
