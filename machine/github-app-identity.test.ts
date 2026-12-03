import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSandboxGitHubEnv,
  buildVerdictCheckPayload,
  createVerifierVerdictTool,
  extractAndScrubGitHubCredentials,
  MACHINE_APP_ID,
  MACHINE_BOT_EMAIL,
  MACHINE_BOT_NAME,
  MACHINE_TOKEN_PERMISSIONS,
  VERDICT_CHECK_NAME,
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

test('buildVerdictCheckPayload maps PASS, PASS+NOTES, and FAIL to check-run conclusions and requires artifacts', () => {
  const sha = 'a'.repeat(40);
  const artifacts = [{ feature: 'Card pipeline', artifact: 'run.json status=finished on PR 88' }];
  const pass = buildVerdictCheckPayload({ repo: 'toddwyder/card-machine', card: 'JUL-441', headSha: sha, verdict: 'PASS', summary: 'Verified live.', artifacts });
  assert.equal(pass.body.name, VERDICT_CHECK_NAME);
  assert.equal(pass.body.conclusion, 'success');
  assert.equal(pass.body.output.title, 'PASS');
  assert.equal(pass.body.output.text?.includes('Card pipeline'), true);
  assert.equal(pass.body.output.text?.includes('run.json status=finished on PR 88'), true);

  const notes = buildVerdictCheckPayload({ repo: 'owner/sample-repo', card: 'JUL-441', headSha: sha, verdict: 'PASS+NOTES', summary: 'Verified with note.', artifacts, details: 'Minor note.' });
  assert.equal(notes.body.conclusion, 'success');
  assert.equal(notes.body.output.text?.includes('Card pipeline'), true);
  assert.equal(notes.body.output.text?.includes('Minor note.'), true);

  const fail = buildVerdictCheckPayload({ repo: 'toddwyder/card-machine', card: 'JUL-441', headSha: sha, verdict: 'FAIL', summary: 'Broken check.', artifacts });
  assert.equal(fail.body.conclusion, 'failure');

  assert.throws(() => buildVerdictCheckPayload({ repo: 'not-a-repo', card: 'JUL-441', headSha: sha, verdict: 'PASS', summary: 'ok', artifacts }), /Invalid repository/);
  assert.throws(() => buildVerdictCheckPayload({ repo: 'toddwyder/card-machine', card: 'JUL-441', headSha: 'short', verdict: 'PASS', summary: 'ok', artifacts }), /Invalid 40-character headSha/);
  assert.throws(() => buildVerdictCheckPayload({ repo: 'toddwyder/card-machine', card: 'JUL-441', headSha: sha, verdict: 'PASS', summary: '   ', artifacts }), /summary must not be empty/);
  assert.throws(() => buildVerdictCheckPayload({ repo: 'toddwyder/card-machine', card: 'JUL-441', headSha: sha, verdict: 'PASS', summary: 'ok', artifacts: [] }), (err: unknown) => (err as Error).message.includes('artifacts must include at least one'));
  assert.throws(() => buildVerdictCheckPayload({ repo: 'toddwyder/card-machine', card: 'JUL-441', headSha: sha, verdict: 'PASS', summary: 'ok', artifacts: [{ feature: 'Run view', artifact: '  ' }] }), (err: unknown) => (err as Error).message.includes('non-empty feature name and observed artifact'));
});

test('buildVerdictCheckPayload names the card the verifier judged against, first in the check-run text', () => {
  const sha = 'a'.repeat(40);
  const artifacts = [{ feature: 'Shipping verdict', artifact: 'check run html_url on PR 99' }];
  const payload = buildVerdictCheckPayload({ repo: 'toddwyder/card-machine', card: 'JUL-441', headSha: sha, verdict: 'PASS', summary: 'Verified live.', artifacts });
  const text = payload.body.output.text ?? '';
  assert.equal(text.split('\n')[0], 'Card: JUL-441', 'the verdict opens with the card it judged, or a passing check names no requirement');
  assert.ok(text.indexOf('Card: JUL-441') < text.indexOf('## Artifacts'));
  assert.throws(
    () => buildVerdictCheckPayload({ repo: 'toddwyder/card-machine', card: '   ', headSha: sha, verdict: 'PASS', summary: 'ok', artifacts }),
    (err: unknown) => (err as Error).message.includes('Verdict card must name the card the verifier judged against.'),
  );
});

test('createVerifierVerdictTool builds a Mastra tool named post_verdict_check', () => {
  const tool = createVerifierVerdictTool({ appId: VERIFIER_APP_ID, privateKeyPem: 'pem' });
  assert.equal(tool.id, 'post_verdict_check');
  assert.ok(tool.inputSchema);
});
