import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  approvalMessage,
  approvalRecordPath,
  approvalTokenHash,
  approvalUrls,
  claimApproval,
  mintApprovalToken,
  readApprovalChannel,
  readApprovalRecord,
  readHandoff,
  writeApprovalRecord,
  type ApprovalRequest,
} from './approval.ts';

const temporary: string[] = [];
function scratch(): string {
  const path = mkdtempSync(join(tmpdir(), 'approval-'));
  temporary.push(path);
  return path;
}
after(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

const AT = new Date('2026-12-07T21:30:00Z');

function setting(root: string, text: string): string {
  const path = join(root, 'approval-channel');
  writeFileSync(path, text, 'utf8');
  return path;
}

describe('the approval channel setting', () => {
  it('sends to the run log when the setting is absent', () => {
    assert.deepEqual(readApprovalChannel(join(scratch(), 'absent')), { name: 'run-log', directory: null });
  });

  it('reads one line, skipping comments and blank lines', () => {
    const root = scratch();
    const path = setting(root, '# the channel\n\nfile /srv/card-evidence/approvals\n');
    assert.deepEqual(readApprovalChannel(path), { name: 'file', directory: '/srv/card-evidence/approvals' });
    assert.deepEqual(readApprovalChannel(setting(root, 'run-log\n')), { name: 'run-log', directory: null });
  });

  it('refuses a channel this machine does not have', () => {
    const path = setting(scratch(), 'email todd@example.com\n');
    assert.throws(
      () => readApprovalChannel(path),
      (error: Error) => error.message.includes('does not have') && error.message.includes('email'),
    );
  });

  it('refuses "file" with no directory', () => {
    const path = setting(scratch(), 'file\n');
    assert.throws(
      () => readApprovalChannel(path),
      (error: Error) => error.message.includes('no directory'),
    );
  });
});

describe('the request', () => {
  const request: ApprovalRequest = {
    runId: '20261207-2051-jul-438',
    card: 'JUL-438',
    repo: 'card-machine',
    pullRequest: 'https://github.com/toddwyder/card-machine/pull/140',
    mergeSha: 'a'.repeat(40),
    liveAddress: 'https://ovh.tail91f394.ts.net/control',
    handoff: { changed: 'Start now starts a run.', whereToLook: 'Mission control.', whatToTry: 'Press Start.' },
    approveUrl: 'https://ovh.tail91f394.ts.net/control/approve?run=x&token=t&answer=approve',
    rejectUrl: 'https://ovh.tail91f394.ts.net/control/approve?run=x&token=t&answer=reject',
  };

  it('says what changed, where to look, what to try, and how to answer', () => {
    const text = approvalMessage(request);
    assert.ok(text.startsWith('# Approval: JUL-438'), text);
    assert.ok(text.includes('## What changed\n\nStart now starts a run.'), text);
    assert.ok(text.includes('## Where to look\n\nMission control.'), text);
    assert.ok(text.includes('## What to try\n\nPress Start.'), text);
    assert.ok(text.includes(`Approve: ${request.approveUrl}`), text);
    assert.ok(text.includes(`Reject: ${request.rejectUrl}`), text);
  });

  it('builds both links on the component’s live address, without a doubled slash', () => {
    assert.deepEqual(approvalUrls('https://ovh.tail91f394.ts.net/control/', 'run-1', 'tok'), {
      approveUrl: 'https://ovh.tail91f394.ts.net/control/approve?run=run-1&token=tok&answer=approve',
      rejectUrl: 'https://ovh.tail91f394.ts.net/control/approve?run=run-1&token=tok&answer=reject',
    });
  });

  it('states plainly when Root left no hand-off', () => {
    assert.deepEqual(readHandoff(scratch()).changed, 'Root recorded no hand-off.');
  });
});

describe('the one-time answer', () => {
  function recorded(): { runDirectory: string; token: string } {
    const runDirectory = scratch();
    mkdirSync(join(runDirectory, 'store'), { recursive: true, mode: 0o750 });
    const token = mintApprovalToken();
    writeApprovalRecord(runDirectory, {
      runId: '20261207-2051-jul-438',
      card: 'JUL-438',
      tokenHash: approvalTokenHash(token),
      sentAt: AT.toISOString(),
      channel: 'run-log',
      destinations: [join(runDirectory, 'store', 'approval-request.md')],
    });
    return { runDirectory, token };
  }

  it('mints a 48-character token that is stored only as its hash', () => {
    const token = mintApprovalToken();
    assert.equal(token.length, 48);
    assert.notEqual(mintApprovalToken(), token);
    const { runDirectory } = recorded();
    const stored = readFileSync(approvalRecordPath(runDirectory), 'utf8');
    assert.ok(!stored.includes(token));
  });

  it('takes the answer once and records it', () => {
    const { runDirectory, token } = recorded();
    const record = claimApproval(runDirectory, token, 'approve', AT);
    assert.equal(record.answer?.decision, 'approve');
    assert.equal(record.answer?.at, AT.toISOString());
    assert.equal(readApprovalRecord(runDirectory)?.answer?.decision, 'approve');
  });

  it('refuses a token that does not match', () => {
    const { runDirectory } = recorded();
    assert.throws(
      () => claimApproval(runDirectory, 'not-the-token', 'approve', AT),
      (error: Error) => error.message.includes('does not match'),
    );
    assert.equal(readApprovalRecord(runDirectory)?.answer, undefined);
  });

  it('refuses a second answer to the same request', () => {
    const { runDirectory, token } = recorded();
    claimApproval(runDirectory, token, 'reject', AT);
    assert.throws(
      () => claimApproval(runDirectory, token, 'approve', AT),
      (error: Error) => error.message.includes('already answered'),
    );
  });

  it('refuses a decision that is neither approve nor reject', () => {
    const { runDirectory, token } = recorded();
    assert.throws(
      () => claimApproval(runDirectory, token, 'maybe', AT),
      (error: Error) => error.message.includes('approve') && error.message.includes('reject'),
    );
  });

  it('refuses an answer when no request was recorded', () => {
    assert.throws(
      () => claimApproval(scratch(), 'anything', 'approve', AT),
      (error: Error) => error.message.includes('no approval request'),
    );
  });
});
