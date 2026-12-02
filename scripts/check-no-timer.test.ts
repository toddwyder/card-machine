import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { findRegexNodes } from './check-no-regex.ts';
import { checkDiffForAddedTimers, NO_TIMER_MESSAGE } from './check-no-timer.ts';

function initGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'check-no-timer-'));
  execFileSync('git', ['-C', dir, 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  writeFileSync(join(dir, 'clean.ts'), 'export const answer = 42;\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'base'], { stdio: 'ignore' });
  return dir;
}

test('check-no-timer.ts holds no regex itself', () => {
  const selfSource = readFileSync(new URL('./check-no-timer.ts', import.meta.url), 'utf8');
  assert.deepEqual(findRegexNodes(selfSource, 'check-no-timer.ts'), []);
});

test('catches a planted JS timer, a planted systemd .timer unit, and a planted workflow schedule', () => {
  const dir = initGitRepo();
  try {
    const base = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    writeFileSync(join(dir, 'poll.ts'), 'export function poll() { return ' + 'setInterval' + '(() => {}, 1000); }\n');
    writeFileSync(join(dir, 'job.timer'), '[Unit]\nDescription=Bad\n[Timer]\nOnBootSec=1m\n');
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, '.github', 'workflows', 'cron.yml'), 'name: cron\non:\n  schedule:\n    - cron: "*/5 * * * *"\n');
    execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'plant timers'], { stdio: 'ignore' });

    const violations = checkDiffForAddedTimers(dir, base);
    assert.equal(violations.length, 3);
    for (const v of violations) {
      assert.equal(v.message, NO_TIMER_MESSAGE);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('passes when a PR adds event-driven workflows and code without timers', () => {
  const dir = initGitRepo();
  try {
    const base = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, '.github', 'workflows', 'deploy.yml'), 'name: deploy\non:\n  push:\n    branches: [main]\n');
    execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'event workflow'], { stdio: 'ignore' });
    assert.deepEqual(checkDiffForAddedTimers(dir, base), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
