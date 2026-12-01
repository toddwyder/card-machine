import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readPullRequestMergeable } from './pull-request-mergeable.ts';

const prUrl = 'https://github.com/toddwyder/card-machine/pull/83';

const ghAnswering = (answers: string[]) => {
  let calls = 0;
  return {
    calls: () => calls,
    runGh: async () => answers[Math.min(calls++, answers.length - 1)] ?? '',
  };
};

test('readPullRequestMergeable reports MERGEABLE when GitHub says the pull request has no conflict', async () => {
  const gh = ghAnswering(['{"mergeable":"MERGEABLE"}']);
  assert.equal(await readPullRequestMergeable({ prUrl, runGh: gh.runGh, waitMs: 0 }), 'MERGEABLE');
  assert.equal(gh.calls(), 1);
});

test('readPullRequestMergeable reports CONFLICTING when GitHub says the pull request conflicts', async () => {
  const gh = ghAnswering(['{"mergeable":"CONFLICTING"}']);
  assert.equal(await readPullRequestMergeable({ prUrl, runGh: gh.runGh, waitMs: 0 }), 'CONFLICTING');
  assert.equal(gh.calls(), 1);
});

test('readPullRequestMergeable reads again while GitHub is still working out the merge, and reports what it settles on', async () => {
  const gh = ghAnswering(['{"mergeable":"UNKNOWN"}', '{"mergeable":"UNKNOWN"}', '{"mergeable":"MERGEABLE"}']);
  assert.equal(await readPullRequestMergeable({ prUrl, runGh: gh.runGh, waitMs: 0 }), 'MERGEABLE');
  assert.equal(gh.calls(), 3);
});

test('readPullRequestMergeable reports UNKNOWN when GitHub never works it out', async () => {
  const gh = ghAnswering(['{"mergeable":"UNKNOWN"}']);
  assert.equal(await readPullRequestMergeable({ prUrl, runGh: gh.runGh, attempts: 3, waitMs: 0 }), 'UNKNOWN');
  assert.equal(gh.calls(), 3);
});

test('readPullRequestMergeable reports null when gh cannot answer', async () => {
  const failing = async () => {
    throw new Error('gh: not authenticated');
  };
  assert.equal(await readPullRequestMergeable({ prUrl, runGh: failing, waitMs: 0 }), null);
});

test('readPullRequestMergeable reports null when gh answers something that is not a mergeable field', async () => {
  const gh = ghAnswering(['garbage']);
  assert.equal(await readPullRequestMergeable({ prUrl, runGh: gh.runGh, waitMs: 0 }), null);
});

// gh colourises its JSON when the environment forces colour, and escape codes make the answer
// unreadable. This drives the reader's own command, a gh on PATH that colours like the real one,
// so a colour-forcing environment cannot quietly turn a conflict into a null.
test('readPullRequestMergeable reads a colour-forcing gh through the real command', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'fake-gh-'));
  const argsFile = join(bin, 'args');
  try {
    writeFileSync(
      join(bin, 'gh'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" > "${argsFile}"`,
        'if [ -n "$FORCE_COLOR$CLICOLOR_FORCE" ]; then',
        `  printf '%s\\n' '\u001b[1;37m{"mergeable":"CONFLICTING"}\u001b[m'`,
        'else',
        `  printf '%s\\n' '{"mergeable":"CONFLICTING"}'`,
        'fi',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const answer = await readPullRequestMergeable({
      prUrl,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, FORCE_COLOR: '1' },
      waitMs: 0,
    });

    assert.equal(answer, 'CONFLICTING');
    assert.equal(readFileSync(argsFile, 'utf8'), `pr view ${prUrl} --json mergeable\n`);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
