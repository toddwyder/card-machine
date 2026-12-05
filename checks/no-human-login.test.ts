import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  LOGIN_FILES,
  NO_HUMAN_LOGIN_MESSAGE,
  TOKEN_BODY_LENGTH,
  TOKEN_PREFIXES,
  checkNoHumanLogin,
} from './no-human-login.ts';

// A token's body, built rather than written out, so this file never carries a string that
// looks like a login to the check it tests.
const TOKEN_BODY = 'a'.repeat(36);

function fakeToken(prefix: string): string {
  return prefix + TOKEN_BODY;
}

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
    writeFileSync(join(h, '.bashrc'), `token=${fakeToken(prefix)}\n`);
    const findings = checkNoHumanLogin([h]);
    assert.equal(findings.length, 1, prefix);
    assert.ok(findings[0]!.message.includes(prefix));
    assert.ok(!findings[0]!.message.includes(TOKEN_BODY));
  }
});

test('a token written into a git config is caught', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  writeFileSync(
    join(h, '.gitconfig'),
    `[url "https://x-access-token:${fakeToken(TOKEN_PREFIXES[0]!)}@github.com/"]\n\tinsteadOf = https://github.com/\n`,
  );
  assert.equal(checkNoHumanLogin([h]).length, 1);
});

test('one finding per home file, not one per token', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  writeFileSync(join(h, '.bashrc'), `export A=${fakeToken('ghp_')}\nexport B=${fakeToken('gho_')}\n`);
  assert.equal(checkNoHumanLogin([h]).length, 1);
});

test('a token handed to every command is the finding', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  writeFileSync(join(h, '.profile'), 'export GITHUB_TOKEN=placeholder-value\n');
  const findings = checkNoHumanLogin([h]);
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes('GITHUB_TOKEN'));
});

test('an empty token variable is not a login', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  writeFileSync(join(h, '.profile'), 'GH_TOKEN=\n: ${GH_TOKEN:=}\n');
  assert.deepEqual(checkNoHumanLogin([h]), []);
});

test('a git credential helper that writes a login down is the finding', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  writeFileSync(join(h, '.gitconfig'), '[credential]\n\thelper = store\n');
  const findings = checkNoHumanLogin([h]);
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes('store'));
});

test('a session environment file is read too', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  mkdirSync(join(h, '.config/environment.d'), { recursive: true });
  writeFileSync(join(h, '.config/environment.d/10-github.conf'), 'GH_TOKEN=placeholder-value\n');
  const findings = checkNoHumanLogin([h]);
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.path.endsWith('10-github.conf'));
});

test('a token in a file nobody expected is found by walking the home', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  mkdirSync(join(h, '.codex/sessions/2026/10/22'), { recursive: true });
  writeFileSync(join(h, '.codex/sessions/2026/10/22/rollout.jsonl'), `{"text":"${fakeToken('github_pat_')}"}\n`);
  mkdirSync(join(h, '.claude'), { recursive: true });
  writeFileSync(join(h, '.claude/settings.json'), JSON.stringify({ token: fakeToken('ghu_') }));
  const findings = checkNoHumanLogin([h]);
  assert.equal(findings.length, 2);
  assert.ok(findings.some(finding => finding.path.endsWith('rollout.jsonl')));
  assert.ok(findings.some(finding => finding.path.endsWith('settings.json')));
});

test('prose that names a prefix, or a short stub, is not a token', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  writeFileSync(
    join(h, 'RESULT.md'),
    'the scan found a ghp_ token, a gho_ value and ghs_only, plus ghp_abcd as a prefix\n',
  );
  const short = 'x'.repeat(TOKEN_BODY_LENGTH - 1);
  writeFileSync(join(h, 'fixture.ts'), `const installation = '${TOKEN_PREFIXES[2]!}${short}';\n`);
  assert.deepEqual(checkNoHumanLogin([h]), []);
});

test('a token inside an installed dependency tree is not read', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  mkdirSync(join(h, 'app/node_modules/left-pad'), { recursive: true });
  writeFileSync(join(h, 'app/node_modules/left-pad/README.md'), `${fakeToken('ghp_')}\n`);
  mkdirSync(join(h, 'app'), { recursive: true });
  writeFileSync(join(h, 'app/index.ts'), 'export default 1;\n');
  assert.deepEqual(checkNoHumanLogin([h]), []);
});

test('a token deep in a file bigger than any buffer is still read', t => {
  const root = fixture(t);
  const h = home(root, 'ubuntu');
  const filler = 'x'.repeat(1_000_000);
  const lines = ['{"text":"a transcript that ran long"}\n', ...Array.from({ length: 6 }, () => `${filler}\n`)];
  lines.push(`{"text":"${fakeToken('github_pat_')}"}\n`);
  writeFileSync(join(h, 'rollout.jsonl'), lines.join(''));
  const findings = checkNoHumanLogin([h]);
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes('github_pat_'));
});

test('the box itself holds no login', () => {
  assert.deepEqual(checkNoHumanLogin(), []);
});
