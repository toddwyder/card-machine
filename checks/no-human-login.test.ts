import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  LOGIN_FILES,
  NO_HUMAN_LOGIN_MESSAGE,
  TOKEN_PREFIXES,
  checkNoHumanLogin,
} from './no-human-login.ts';

function fixture(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), 'no-human-login-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function home(root: string, user: string): string {
  const path = join(root, user);
  mkdirSync(path, { recursive: true });
  return path;
}

test('an empty home holds no login', t => {
  const root = fixture(t);
  assert.deepEqual(checkNoHumanLogin([home(root, 'card-owner')]), []);
});

test('gh needs no host configuration until someone signs in', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  mkdirSync(join(h, '.config/gh'), { recursive: true });
  writeFileSync(join(h, '.config/gh/config.yml'), 'version: 1\ngit_protocol: https\n');
  assert.deepEqual(checkNoHumanLogin([h]), []);
});

test('a gh login is the finding', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  mkdirSync(join(h, '.config/gh'), { recursive: true });
  writeFileSync(join(h, '.config/gh/hosts.yml'), 'github.com:\n  oauth_token: x\n');
  const findings = checkNoHumanLogin([h]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.path, join(h, LOGIN_FILES[0]!));
  assert.ok(findings[0]!.message.includes(NO_HUMAN_LOGIN_MESSAGE));
});

test('stored git and netrc credentials are findings too', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  writeFileSync(join(h, '.git-credentials'), 'https://user:token@github.com\n');
  writeFileSync(join(h, '.netrc'), 'machine github.com login user password token\n');
  assert.equal(checkNoHumanLogin([h]).length, 2);
});

test('every GitHub token prefix in a shell file is caught', t => {
  for (const prefix of TOKEN_PREFIXES) {
    const root = fixture(t);
    const h = home(root, 'ubuntu');
    writeFileSync(join(h, '.bashrc'), `export GH_TOKEN=${prefix}abcdefghijklmnop\n`);
    const findings = checkNoHumanLogin([h]);
    assert.equal(findings.length, 1, prefix);
    assert.ok(findings[0]!.message.includes(prefix));
    assert.ok(!findings[0]!.message.includes('abcdefghijklmnop'));
  }
});

test('a token written into a git config is caught', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  writeFileSync(join(h, '.gitconfig'), `[url "https://x-access-token:ghp_short@github.com/"]\n\tinsteadOf = https://github.com/\n`);
  assert.equal(checkNoHumanLogin([h]).length, 1);
});

test('one finding per home file, not one per token', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  writeFileSync(join(h, '.bashrc'), 'export A=ghp_one\nexport B=ghp_two\n');
  assert.equal(checkNoHumanLogin([h]).length, 1);
});

test('the box itself holds no login', () => {
  assert.deepEqual(checkNoHumanLogin(), []);
});
