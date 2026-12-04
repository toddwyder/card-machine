import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { findRegexNodes } from './check-no-regex.ts';
import { APPROVED_SCHEDULES, checkDiffForAddedTimers, describeApprovedSchedules, NO_TIMER_MESSAGE } from './check-no-timer.ts';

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

test('the approved list holds exactly the two schedules Todd approved, and names them in a refusal', () => {
  assert.deepEqual(
    APPROVED_SCHEDULES.map((entry) => `${entry.what}|${entry.cadence}`),
    ["Root's hourly audit|0 * * * *", 'Weekly skills update|weekly'],
  );
  assert.equal(APPROVED_SCHEDULES.some((entry) => entry.path !== undefined), false, 'both approvals are armed outside a checkout');
  assert.ok(describeApprovedSchedules().includes("Root's hourly audit"));
  assert.ok(NO_TIMER_MESSAGE.includes('Weekly skills update'));
});

test('a schedule a checkout holds is refused even at the approved cadence', () => {
  const dir = initGitRepo();
  try {
    const base = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, '.github', 'workflows', 'audit.yml'), 'name: audit\non:\n  schedule:\n    - cron: "0 * * * *"\n');
    execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'hourly workflow'], { stdio: 'ignore' });

    const violations = checkDiffForAddedTimers(dir, base);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].path, '.github/workflows/audit.yml');
    assert.equal(violations[0].message, NO_TIMER_MESSAGE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test('catches swapping an existing JS timer for a different timer in the same file', () => {
  const dir = initGitRepo();
  try {
    writeFileSync(join(dir, 'legacy.ts'), 'export function beat() { return ' + 'setInterval' + '(() => {}, 1000); }\n');
    execFileSync('git', ['-C', dir, 'add', 'legacy.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'legacy timer'], { stdio: 'ignore' });
    const base = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    writeFileSync(join(dir, 'legacy.ts'), 'export function beat() { return ' + 'setTimeout' + '(() => {}, 5000); }\n');
    execFileSync('git', ['-C', dir, 'add', 'legacy.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'swap timer'], { stdio: 'ignore' });

    const violations = checkDiffForAddedTimers(dir, base);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].path, 'legacy.ts');
    assert.equal(violations[0].line, 1);
    assert.equal(violations[0].message, NO_TIMER_MESSAGE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('passes when a PR moves an existing timer further down the same file', () => {
  const dir = initGitRepo();
  try {
    const beat = 'export function beat() { return ' + 'setInterval' + '(() => {}, 1000); }\n';
    writeFileSync(join(dir, 'legacy.ts'), `${beat}export const padding = 1;\n`.repeat(1) + 'export const tail = 0;\n');
    execFileSync('git', ['-C', dir, 'add', 'legacy.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'legacy timer'], { stdio: 'ignore' });
    const base = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    const filler = Array.from({ length: 40 }, (_, i) => `export const line${i} = ${i};\n`).join('');
    writeFileSync(join(dir, 'legacy.ts'), `export const padding = 1;\nexport const tail = 0;\n${filler}${beat}`);
    execFileSync('git', ['-C', dir, 'add', 'legacy.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'move the timer down'], { stdio: 'ignore' });

    assert.deepEqual(checkDiffForAddedTimers(dir, base), [], 'a timer that only changed place is the timer the file already had');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('catches a timer that moved and changed while it moved', () => {
  const dir = initGitRepo();
  try {
    const beat = 'export function beat() { return ' + 'setInterval' + '(() => {}, 1000); }\n';
    writeFileSync(join(dir, 'legacy.ts'), `${beat}export const tail = 0;\n`);
    execFileSync('git', ['-C', dir, 'add', 'legacy.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'legacy timer'], { stdio: 'ignore' });
    const base = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    const filler = Array.from({ length: 40 }, (_, i) => `export const line${i} = ${i};\n`).join('');
    const slower = 'export function beat() { return ' + 'setInterval' + '(() => {}, 5000); }\n';
    writeFileSync(join(dir, 'legacy.ts'), `export const tail = 0;\n${filler}${slower}`);
    execFileSync('git', ['-C', dir, 'add', 'legacy.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'move and slow the timer'], { stdio: 'ignore' });

    const violations = checkDiffForAddedTimers(dir, base);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].path, 'legacy.ts');
    assert.equal(violations[0].message, NO_TIMER_MESSAGE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('passes when a PR adds event-driven workflows and leaves an existing timer untouched', () => {
  const dir = initGitRepo();
  try {
    writeFileSync(join(dir, 'legacy.ts'), 'export function beat() { return ' + 'setInterval' + '(() => {}, 1000); }\n');
    execFileSync('git', ['-C', dir, 'add', 'legacy.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'legacy timer'], { stdio: 'ignore' });
    const base = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    writeFileSync(join(dir, 'legacy.ts'), 'export const kept = 1;\nexport function beat() { return ' + 'setInterval' + '(() => {}, 1000); }\n');
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, '.github', 'workflows', 'deploy.yml'), 'name: deploy\non:\n  push:\n    branches: [main]\n');
    execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'event workflow'], { stdio: 'ignore' });
    assert.deepEqual(checkDiffForAddedTimers(dir, base), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
