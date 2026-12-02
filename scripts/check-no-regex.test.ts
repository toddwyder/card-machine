import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkDiffForAddedRegex, findRegexNodes, NO_REGEX_MESSAGE } from './check-no-regex.ts';

function initGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'check-no-regex-'));
  execFileSync('git', ['-C', dir, 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  writeFileSync(join(dir, 'clean.ts'), 'export const answer = 42;\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'base'], { stdio: 'ignore' });
  return dir;
}

test('check-no-regex.ts holds no regex itself', () => {
  const selfSource = readFileSync(new URL('./check-no-regex.ts', import.meta.url), 'utf8');
  assert.deepEqual(findRegexNodes(selfSource, 'check-no-regex.ts'), []);
});

test('catches a planted regex literal and a planted RegExp constructor in a PR diff', () => {
  const dir = initGitRepo();
  try {
    const base = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const planted = [
      'export const a = ' + '/' + 'abc' + '/i;',
      'export const b = new ' + 'RegExp' + '("xyz");',
    ].join('\n') + '\n';
    writeFileSync(join(dir, 'planted.ts'), planted);
    execFileSync('git', ['-C', dir, 'add', 'planted.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'plant regex'], { stdio: 'ignore' });

    const violations = checkDiffForAddedRegex(dir, base);
    assert.equal(violations.length, 2);
    assert.equal(violations[0].message, NO_REGEX_MESSAGE);
    assert.equal(violations[1].message, NO_REGEX_MESSAGE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('catches swapping an existing regex for a different one in the same file', () => {
  const dir = initGitRepo();
  try {
    writeFileSync(join(dir, 'legacy.ts'), 'export const pat = ' + '/' + 'old-pattern' + '/;\n');
    execFileSync('git', ['-C', dir, 'add', 'legacy.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'legacy regex'], { stdio: 'ignore' });
    const base = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    writeFileSync(join(dir, 'legacy.ts'), 'export const pat = ' + '/' + 'new-pattern' + '/;\n');
    execFileSync('git', ['-C', dir, 'add', 'legacy.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'swap regex'], { stdio: 'ignore' });

    const violations = checkDiffForAddedRegex(dir, base);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].path, 'legacy.ts');
    assert.equal(violations[0].line, 1);
    assert.equal(violations[0].message, NO_REGEX_MESSAGE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('passes when an existing regex is untouched and plain TypeScript is added', () => {
  const dir = initGitRepo();
  try {
    writeFileSync(join(dir, 'legacy.ts'), 'export const pat = ' + '/' + 'kept' + '/;\n');
    execFileSync('git', ['-C', dir, 'add', 'legacy.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'legacy regex'], { stdio: 'ignore' });
    const base = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    writeFileSync(
      join(dir, 'legacy.ts'),
      'export function starts(s: string) { return s.startsWith("JUL-"); }\nexport const pat = ' + '/' + 'kept' + '/;\n',
    );
    execFileSync('git', ['-C', dir, 'add', 'legacy.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'plain code'], { stdio: 'ignore' });
    assert.deepEqual(checkDiffForAddedRegex(dir, base), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
