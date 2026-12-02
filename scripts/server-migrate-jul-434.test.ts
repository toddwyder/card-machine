import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CARD_MACHINE_RUNNER_UNIT,
  FORK_APPROVAL_POLICY,
  installMainWorkflowHook,
  migrateServer,
  REPO_ROOT,
  resolveLatestRunnerRelease,
  RETIRED_SYSTEM_UNITS,
  RETIRED_USER_UNITS,
  verifyFileSha256,
} from './server-migrate-jul-434.ts';

test('resolveLatestRunnerRelease fetches the current GitHub runner release with a reachable URL and sha256 digest', () => {
  const release = resolveLatestRunnerRelease();
  assert.equal(release.name.startsWith('actions-runner-linux-x64-'), true);
  assert.equal(release.name.endsWith('.tar.gz'), true);
  assert.equal(release.downloadUrl.startsWith('https://github.com/actions/runner/releases/download/'), true);
  assert.equal(release.sha256.length, 64);

  const status = execFileSync('curl', ['-sIL', '-o', '/dev/null', '-w', '%{http_code}', release.downloadUrl], { encoding: 'utf8' }).trim();
  assert.equal(status, '200', `expected 200 from ${release.downloadUrl}, got ${status}`);
});

test('verifyFileSha256 accepts matching bytes and refuses a download with a mismatched checksum', () => {
  const dir = mkdtempSync(join(tmpdir(), 'runner-checksum-'));
  try {
    const good = join(dir, 'good.tar.gz');
    writeFileSync(good, 'runner-archive-bytes');
    const digest = createHash('sha256').update('runner-archive-bytes').digest('hex');
    assert.equal(verifyFileSha256(good, digest), digest);
    assert.equal(existsSync(good), true);

    const tampered = join(dir, 'tampered.tar.gz');
    writeFileSync(tampered, 'tampered-bytes');
    assert.throws(() => verifyFileSha256(tampered, digest), (err: unknown) => String((err as Error)?.message ?? err).includes('Checksum mismatch'));
    assert.equal(existsSync(tampered), false, 'tampered download must be deleted on checksum mismatch');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrateServer runs cleanly on a copy and succeeds a second time (idempotent)', () => {
  const root = mkdtempSync(join(tmpdir(), 'server-migrate-jul-434-'));
  const homeDir = join(root, 'home', 'ubuntu');
  const userSystemd = join(homeDir, '.config', 'systemd', 'user');
  const etcSystemd = join(root, 'etc', 'systemd', 'system');
  const juliaConfig = join(homeDir, '.config', 'julia');
  const localBin = join(homeDir, '.local', 'bin');
  const scratch = join(homeDir, '.local', 'state', 'julia-scratch');
  const optDir = join(root, 'opt');
  const varLibDir = join(root, 'var', 'lib');

  const prevModelsEnv = process.env.PSTACK_MODELS_FILE;
  delete process.env.PSTACK_MODELS_FILE;

  try {
    mkdirSync(join(homeDir, '.agents'), { recursive: true });
    mkdirSync(join(homeDir, 'home', 'docs', 'harness'), { recursive: true });
    mkdirSync(join(userSystemd, 'timers.target.wants'), { recursive: true });
    mkdirSync(join(userSystemd, 'default.target.wants'), { recursive: true });
    mkdirSync(join(userSystemd, 'datasette-viewer.service.d'), { recursive: true });
    mkdirSync(join(etcSystemd, 'timers.target.wants'), { recursive: true });
    mkdirSync(juliaConfig, { recursive: true });
    mkdirSync(localBin, { recursive: true });
    mkdirSync(join(scratch, 'executor-trial'), { recursive: true });
    mkdirSync(join(scratch, 'executor-src'), { recursive: true });
    mkdirSync(join(homeDir, '.executor'), { recursive: true });
    mkdirSync(join(homeDir, 'datasette-viewer'), { recursive: true });
    mkdirSync(join(optDir, 'executor-trial'), { recursive: true });
    mkdirSync(join(varLibDir, 'executor-trial'), { recursive: true });

    // Seed pstack-models.md with all 4 required stage lines
    writeFileSync(
      join(homeDir, '.agents', 'pstack-models.md'),
      ['build: prov/b', 'babysit: prov/bab', 'shipping: prov/s', 'shipping-verifier: prov/v'].join('\n') + '\n',
    );
    writeFileSync(join(homeDir, 'home', 'docs', 'harness', 'mastra-code.md'), 'Models come from `dashboard/config/roles.json`.\n');
    writeFileSync(join(userSystemd, 'card-builder.slice'), '[Slice]\n');
    writeFileSync(join(userSystemd, 'card-machine-run-view.service'), '[Unit]\n');
    for (const unit of RETIRED_USER_UNITS) {
      writeFileSync(join(userSystemd, unit), '[Unit]\n');
    }
    writeFileSync(join(etcSystemd, 'actions.runner.toddwyder-Moneypenny.moneypenny-vps.service'), '[Unit]\n');
    for (const unit of RETIRED_SYSTEM_UNITS) {
      writeFileSync(join(etcSystemd, unit), '[Unit]\n');
    }
    writeFileSync(join(juliaConfig, 'lead-model'), 'old\n');
    writeFileSync(join(juliaConfig, 'lead-model.prev-20261122'), 'old\n');
    writeFileSync(join(juliaConfig, 'lead-role-models.md'), 'old\n');
    writeFileSync(join(juliaConfig, 'vercel-protection-bypass'), 'keep-me\n');
    writeFileSync(join(localBin, 'memory-watch.sh'), '#!/bin/sh\n');
    writeFileSync(join(localBin, 'executor'), 'binary\n');
    writeFileSync(join(localBin, 'gh'), 'keep-me\n');

    const report1 = migrateServer({ homeDir, etcSystemdDir: etcSystemd, optDir, varLibDir, liveSystem: false });
    assert.equal(report1.forkApprovalPolicy, FORK_APPROVAL_POLICY);
    assert.equal(report1.harnessUpdated, true);
    const harnessAfter = readFileSync(join(homeDir, 'home', 'docs', 'harness', 'mastra-code.md'), 'utf8');
    assert.equal(harnessAfter.includes('roles.json'), false);
    assert.equal(harnessAfter.includes('pstack-models.md'), true);

    assert.deepEqual(readdirSync(userSystemd).sort(), [
      'card-builder.slice',
      'card-machine-run-view.service',
      'default.target.wants',
      'timers.target.wants',
    ]);
    assert.deepEqual(readdirSync(etcSystemd).sort(), [
      'actions.runner.toddwyder-Moneypenny.moneypenny-vps.service',
      CARD_MACHINE_RUNNER_UNIT,
      'timers.target.wants',
    ]);
    assert.deepEqual(readdirSync(juliaConfig), ['vercel-protection-bypass']);
    assert.deepEqual(readdirSync(localBin), ['gh']);

    // Second run on the same root must succeed idempotently
    const report2 = migrateServer({ homeDir, etcSystemdDir: etcSystemd, optDir, varLibDir, liveSystem: false });
    assert.equal(report2.harnessUpdated, false);
    assert.deepEqual(report2.unitsRemoved, []);
    assert.deepEqual(report2.filesRemoved, []);
  } finally {
    if (prevModelsEnv !== undefined) process.env.PSTACK_MODELS_FILE = prevModelsEnv;
    rmSync(root, { recursive: true, force: true });
  }
});

test('update-report workflow uses pull_request_target without checking out PR code', () => {
  const yml = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'update-report.yml'), 'utf8');
  assert.equal(yml.includes('pull_request_target:'), true);
  assert.equal(yml.includes('\n  pull_request:'), false);
  assert.equal(yml.includes('pull_request.head'), false);
});

test('installMainWorkflowHook allows refs/heads/main workflows and refuses PR branch workflows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'runner-hook-'));
  try {
    const first = installMainWorkflowHook(dir);
    assert.equal(first.envUpdated, true);
    const second = installMainWorkflowHook(dir);
    assert.equal(second.envUpdated, false);

    execFileSync(first.hookPath, [], {
      env: { ...process.env, GITHUB_WORKFLOW_REF: 'toddwyder/card-machine/.github/workflows/update-report.yml@refs/heads/main' },
    });

    assert.throws(
      () => execFileSync(first.hookPath, [], {
        env: { ...process.env, GITHUB_WORKFLOW_REF: 'toddwyder/card-machine/.github/workflows/update-report.yml@refs/pull/89/merge' },
        stdio: 'pipe',
      }),
      (err: unknown) => String((err as { stderr?: Buffer })?.stderr ?? err).includes('refs/heads/main'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
