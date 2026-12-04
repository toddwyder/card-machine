import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSandboxGitHubEnv,
  extractAndScrubGitHubCredentials,
  MACHINE_APP_ID,
  MACHINE_BOT_EMAIL,
  MACHINE_BOT_NAME,
  MACHINE_TOKEN_PERMISSIONS,
  VERIFIER_APP_ID,
} from './github-app-identity.ts';

test('extractAndScrubGitHubCredentials reads both keys into memory and removes secrets and OP_* from env', () => {
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    OP_SERVICE_ACCOUNT_TOKEN: 'sa-secret',
    OP_CACHE: 'false',
    GITHUB_APP_ID: '6003075',
    GITHUB_APP_PRIVATE_KEY: 'machine-key-pem',
    GITHUB_VERIFIER_APP_ID: '6003704',
    GITHUB_VERIFIER_PRIVATE_KEY: 'verifier-key-pem',
    GH_TOKEN: 'stale-personal-token',
  };

  const creds = extractAndScrubGitHubCredentials(env);
  assert.deepEqual(creds, {
    machine: { appId: MACHINE_APP_ID, privateKeyPem: 'machine-key-pem' },
    verifier: { appId: VERIFIER_APP_ID, privateKeyPem: 'verifier-key-pem' },
  });
  assert.equal(env.GITHUB_APP_PRIVATE_KEY, undefined);
  assert.equal(env.GITHUB_VERIFIER_PRIVATE_KEY, undefined);
  assert.equal(env.OP_SERVICE_ACCOUNT_TOKEN, undefined);
  assert.equal(env.OP_CACHE, undefined);
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.PATH, '/usr/bin');
});

test('extractAndScrubGitHubCredentials throws naming the missing key when either or both keys are absent', () => {
  assert.throws(
    () => extractAndScrubGitHubCredentials({ PATH: '/usr/bin' }),
    (err: unknown) => {
      const msg = (err as Error).message;
      return msg.includes('GITHUB_APP_PRIVATE_KEY') && msg.includes('GITHUB_VERIFIER_PRIVATE_KEY');
    },
  );
  assert.throws(
    () => extractAndScrubGitHubCredentials({ GITHUB_APP_PRIVATE_KEY: 'only-machine' }),
    (err: unknown) => {
      const msg = (err as Error).message;
      return msg.includes('GITHUB_VERIFIER_PRIVATE_KEY') && !msg.includes('GITHUB_APP_PRIVATE_KEY');
    },
  );
  assert.throws(
    () => extractAndScrubGitHubCredentials({ GITHUB_VERIFIER_PRIVATE_KEY: 'only-verifier' }),
    (err: unknown) => {
      const msg = (err as Error).message;
      return msg.includes('GITHUB_APP_PRIVATE_KEY') && !msg.includes('GITHUB_VERIFIER_PRIVATE_KEY');
    },
  );
});

test('buildSandboxGitHubEnv strips secrets, isolates GH_CONFIG_DIR, and sets bot git identity', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'gh-sandbox-env-'));
  const ghConfigDir = join(scratch, 'gh-config');
  try {
    const out = buildSandboxGitHubEnv({
      baseEnv: {
        PATH: '/usr/bin',
        OP_SERVICE_ACCOUNT_TOKEN: 'secret-op',
        GITHUB_APP_PRIVATE_KEY: 'secret-machine',
        GITHUB_VERIFIER_PRIVATE_KEY: 'secret-verifier',
        GITHUB_TOKEN: 'old-token',
      },
      token: 'inst-token-123',
      ghConfigDir,
    });
    assert.equal(out.OP_SERVICE_ACCOUNT_TOKEN, undefined);
    assert.equal(out.GITHUB_APP_PRIVATE_KEY, undefined);
    assert.equal(out.GITHUB_VERIFIER_PRIVATE_KEY, undefined);
    assert.equal(out.GITHUB_TOKEN, undefined);
    assert.equal(out.GH_TOKEN, 'inst-token-123');
    assert.equal(out.GH_CONFIG_DIR, ghConfigDir);
    assert.equal(existsSync(ghConfigDir), true);
    assert.equal(out.GIT_AUTHOR_NAME, MACHINE_BOT_NAME);
    assert.equal(out.GIT_AUTHOR_EMAIL, MACHINE_BOT_EMAIL);
    assert.equal(out.GIT_COMMITTER_NAME, MACHINE_BOT_NAME);
    assert.equal(out.GIT_COMMITTER_EMAIL, MACHINE_BOT_EMAIL);
    assert.equal(out.GIT_CONFIG_VALUE_1, '!/usr/bin/gh auth git-credential');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('machine token permissions never grant checks:write', () => {
  assert.equal(MACHINE_TOKEN_PERMISSIONS.checks, 'read');
  assert.equal(MACHINE_TOKEN_PERMISSIONS.contents, 'write');
  assert.equal(MACHINE_TOKEN_PERMISSIONS.pull_requests, 'write');
});
