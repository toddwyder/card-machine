import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CARD_MACHINE_RUNNER_UNIT,
  migrateServer,
  RETIRED_SYSTEM_UNITS,
  RETIRED_USER_UNITS,
} from './server-migrate-jul-434.ts';
import { readCardStageModels } from '../dashboard/lib/model-settings.ts';

test('migrateServer run on a copy of current server units and configs leaves exactly the intended set', () => {
  const root = mkdtempSync(join(tmpdir(), 'server-migrate-jul-434-'));
  const homeDir = join(root, 'home', 'ubuntu');
  const userSystemd = join(homeDir, '.config', 'systemd', 'user');
  const etcSystemd = join(root, 'etc', 'systemd', 'system');
  const juliaConfig = join(homeDir, '.config', 'julia');
  const localBin = join(homeDir, '.local', 'bin');
  const scratch = join(homeDir, '.local', 'state', 'julia-scratch');
  const optDir = join(root, 'opt');
  const varLibDir = join(root, 'var', 'lib');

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

    // Seed current pstack-models.md without stage/verifier lines
    writeFileSync(join(homeDir, '.agents', 'pstack-models.md'), 'feature, refactoring: commandcode/deepseek/deepseek-v4.1-flash\n');
    // Seed current harness doc referencing roles.json
    writeFileSync(join(homeDir, 'home', 'docs', 'harness', 'mastra-code.md'), 'Models come from `dashboard/config/roles.json`.\n');
    // Seed current user units (retired + kept)
    writeFileSync(join(userSystemd, 'card-builder.slice'), '[Slice]\n');
    writeFileSync(join(userSystemd, 'card-machine-run-view.service'), '[Unit]\n');
    for (const unit of RETIRED_USER_UNITS) {
      writeFileSync(join(userSystemd, unit), '[Unit]\n');
    }
    // Seed current system units (retired + kept)
    writeFileSync(join(etcSystemd, 'actions.runner.toddwyder-Moneypenny.moneypenny-vps.service'), '[Unit]\n');
    for (const unit of RETIRED_SYSTEM_UNITS) {
      writeFileSync(join(etcSystemd, unit), '[Unit]\n');
    }
    // Seed lead-model* and vercel-protection-bypass
    writeFileSync(join(juliaConfig, 'lead-model'), 'commandcode/deepseek/deepseek-v4.1-flash\n');
    writeFileSync(join(juliaConfig, 'lead-model.prev-20261122'), 'old\n');
    writeFileSync(join(juliaConfig, 'lead-role-models.md'), 'old\n');
    writeFileSync(join(juliaConfig, 'vercel-protection-bypass'), 'keep-me\n');
    // Seed memory-watch.sh and executor bin
    writeFileSync(join(localBin, 'memory-watch.sh'), '#!/bin/sh\n');
    writeFileSync(join(localBin, 'executor'), 'binary\n');
    writeFileSync(join(localBin, 'gh'), 'keep-me\n');

    const report = migrateServer({ homeDir, etcSystemdDir: etcSystemd, optDir, varLibDir, liveSystem: false });

    // 1. Models file has all stage + verifier lines matching roles.json today
    const models = readCardStageModels('fallback', report.modelsUpdated);
    assert.deepEqual(models, {
      build: 'commandcode/deepseek/deepseek-v4.1-flash',
      babysit: 'commandcode/deepseek/deepseek-v4.1-flash',
      shipping: 'commandcode/deepseek/deepseek-v4.1-flash',
      verifier: 'openai/gpt-6.1-sol',
    });

    // 2. Harness doc updated away from roles.json
    assert.equal(report.harnessUpdated, true);
    const harnessAfter = readFileSync(join(homeDir, 'home', 'docs', 'harness', 'mastra-code.md'), 'utf8');
    assert.equal(harnessAfter.includes('roles.json'), false);
    assert.equal(harnessAfter.includes('pstack-models.md'), true);

    // 3. Exact user units remaining: only card-builder.slice, card-machine-run-view.service, and wants dirs
    const remainingUser = readdirSync(userSystemd).sort();
    assert.deepEqual(remainingUser, [
      'card-builder.slice',
      'card-machine-run-view.service',
      'default.target.wants',
      'timers.target.wants',
    ]);

    // 4. Exact system units remaining: Moneypenny runner + new card-machine runner
    const remainingSystem = readdirSync(etcSystemd).sort();
    assert.deepEqual(remainingSystem, [
      'actions.runner.toddwyder-Moneypenny.moneypenny-vps.service',
      CARD_MACHINE_RUNNER_UNIT,
      'timers.target.wants',
    ]);

    // 5. Lead-model files gone, vercel-protection-bypass kept
    assert.deepEqual(readdirSync(juliaConfig), ['vercel-protection-bypass']);

    // 6. memory-watch, datasette-viewer, and all Executor trial leftovers gone; gh kept
    assert.deepEqual(readdirSync(localBin), ['gh']);
    assert.equal(existsSync(join(homeDir, 'datasette-viewer')), false);
    assert.equal(existsSync(join(homeDir, '.executor')), false);
    assert.equal(existsSync(join(scratch, 'executor-trial')), false);
    assert.equal(existsSync(join(scratch, 'executor-src')), false);
    assert.equal(existsSync(join(optDir, 'executor-trial')), false);
    assert.equal(existsSync(join(varLibDir, 'executor-trial')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
