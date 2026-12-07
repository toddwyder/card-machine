// The approval request that ends a card run: one message to Todd, one answer back.
//
// The run stops here until he answers. The message says what changed, where to look and what to
// try, and carries two one-time links. The channel is a setting — a file the operator edits —
// so the same workflow delivers to the run log until a real channel is named, and the next
// request lands wherever the setting points after that.
//
// Nothing in this file talks to a network. The caller hands in a `sendApproval` that writes
// where the setting says; the message, the token and its one-time check live here.

import { randomBytes, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Where the operator writes one line naming the channel: `run-log`, or `file <directory>`. */
export const APPROVAL_SETTINGS_FILE = '/home/ubuntu/.agents/approval-channel';
export const APPROVAL_FILE = 'approval.json';
export const HANDOFF_FILE = 'handoff.json';
export const DEFAULT_APPROVAL_CHANNEL = 'run-log';

export interface ApprovalChannel {
  name: 'run-log' | 'file';
  /** The directory the `file` channel writes into; null for the run log. */
  directory: string | null;
}

export interface ApprovalHandoff {
  changed: string;
  whereToLook: string;
  whatToTry: string;
}

export interface ApprovalRequest {
  runId: string;
  card: string;
  repo: string;
  pullRequest: string;
  mergeSha: string;
  liveAddress: string;
  handoff: ApprovalHandoff;
  approveUrl: string;
  rejectUrl: string;
}

export interface ApprovalSent {
  channel: string;
  destinations: string[];
}

export interface ApprovalAnswer {
  decision: string;
  at: string;
}

export interface ApprovalRecord {
  runId: string;
  card: string;
  tokenHash: string;
  sentAt: string;
  channel: string;
  destinations: string[];
  answer?: ApprovalAnswer;
}

/** Read the one-line channel setting. A missing file means the run log. */
export function readApprovalChannel(file = APPROVAL_SETTINGS_FILE, read = readFileSync): ApprovalChannel {
  let text = '';
  try {
    text = read(file, 'utf8');
  } catch {
    return { name: 'run-log', directory: null };
  }
  const line = text
    .split('\n')
    .map(part => part.trim())
    .find(part => part !== '' && !part.startsWith('#'));
  if (!line) return { name: 'run-log', directory: null };
  const space = line.indexOf(' ');
  const name = space === -1 ? line : line.slice(0, space);
  const rest = space === -1 ? '' : line.slice(space + 1).trim();
  if (name === 'run-log') return { name: 'run-log', directory: null };
  if (name === 'file') {
    if (rest === '') {
      throw new Error(`The approval channel setting names "file" with no directory: ${file}.`);
    }
    return { name: 'file', directory: rest };
  }
  throw new Error(
    `The approval channel setting names "${name}", which this machine does not have. Channels: run-log, file <directory>. Setting: ${file}.`,
  );
}

/** A token a person can carry in a link: 48 hex characters, minted once per request. */
export function mintApprovalToken(): string {
  return randomBytes(24).toString('hex');
}

export function approvalTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function approvalRecordPath(runDirectory: string): string {
  return join(runDirectory, 'store', APPROVAL_FILE);
}

export function readApprovalRecord(runDirectory: string): ApprovalRecord | null {
  const path = approvalRecordPath(runDirectory);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as ApprovalRecord;
}

export function writeApprovalRecord(runDirectory: string, record: ApprovalRecord): void {
  const path = approvalRecordPath(runDirectory);
  mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

/** Root's own words, when it left them. The request says so plainly when it did not. */
export function readHandoff(runDirectory: string): ApprovalHandoff {
  const path = join(runDirectory, 'store', HANDOFF_FILE);
  if (!existsSync(path)) {
    return {
      changed: 'Root recorded no hand-off.',
      whereToLook: 'Root recorded no hand-off.',
      whatToTry: 'Root recorded no hand-off.',
    };
  }
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<ApprovalHandoff>;
  return {
    changed: parsed.changed?.trim() || 'Root recorded no hand-off.',
    whereToLook: parsed.whereToLook?.trim() || 'Root recorded no hand-off.',
    whatToTry: parsed.whatToTry?.trim() || 'Root recorded no hand-off.',
  };
}

export function approvalMessage(request: ApprovalRequest): string {
  return [
    `# Approval: ${request.card}`,
    '',
    `Run: ${request.runId}`,
    `Repository: ${request.repo}`,
    `Pull request: ${request.pullRequest}`,
    `Merge commit: ${request.mergeSha}`,
    `Live: ${request.liveAddress}`,
    '',
    '## What changed',
    '',
    request.handoff.changed,
    '',
    '## Where to look',
    '',
    request.handoff.whereToLook,
    '',
    '## What to try',
    '',
    request.handoff.whatToTry,
    '',
    '## Answer',
    '',
    `Approve: ${request.approveUrl}`,
    `Reject: ${request.rejectUrl}`,
    '',
  ].join('\n');
}

/** The two links a message carries, in the one shape mission control serves. */
export function approvalUrls(liveAddress: string, runId: string, token: string): { approveUrl: string; rejectUrl: string } {
  let root = liveAddress;
  while (root.endsWith('/')) root = root.slice(0, -1);
  const base = `${root}/approve?run=${runId}&token=${token}`;
  return { approveUrl: `${base}&answer=approve`, rejectUrl: `${base}&answer=reject` };
}

/**
 * Claim a one-time token for an answer. A used token, an unknown one, or a decision that is
 * neither approve nor reject is refused with the reason; the record is only written after the
 * token checks out, so two answers cannot both win.
 */
export function claimApproval(runDirectory: string, token: string, decision: string, at: Date): ApprovalRecord {
  if (decision !== 'approve' && decision !== 'reject') {
    throw new Error(`An approval answer is "approve" or "reject", not "${decision}".`);
  }
  const record = readApprovalRecord(runDirectory);
  if (!record) throw new Error('This run has no approval request recorded.');
  if (record.answer) throw new Error(`This approval was already answered: ${record.answer.decision} at ${record.answer.at}.`);
  if (!token || approvalTokenHash(token) !== record.tokenHash) throw new Error('That approval token does not match this run.');
  record.answer = { decision, at: at.toISOString() };
  writeApprovalRecord(runDirectory, record);
  return record;
}
