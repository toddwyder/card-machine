import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CANARY_CONTENT,
  geminiSeat,
  judgeAnswer,
  judgeTiming,
  leaks,
  readBaseline,
  readRouteOptions,
  writeBaseline,
} from './gemini-route.ts';

function refuses(block: () => unknown, text: string): void {
  try {
    block();
  } catch (error) {
    assert.ok(String((error as Error).message).includes(text), String((error as Error).message));
    return;
  }
  assert.fail(`expected a refusal mentioning ${text}`);
}

const MODELS = [
  '# defaults: 3',
  'judgment and prose, root: commandcode/deepseek/deepseek-v4.1-flash',
  'swarm workers: anthropic/claude-sonnet-5-5',
  'review panels: gemini-4-neon-xhigh',
  'arena cross-judge pool: gemini-4-neon-xhigh',
].join('\n');

test('the check finds the seat the models file names for Gemini', () => {
  assert.deepEqual(geminiSeat(MODELS), { seat: 'review-panels', model: 'gemini-4-neon-xhigh' });
});

test('a Gemini line on a seat that runs inside Mastra does not name a seat', () => {
  const models = ['judgment and prose: gemini-4-neon-xhigh'].join('\n');
  refuses(() => geminiSeat(models), 'text-only seat');
});

test('a models file with no Gemini line names no seat', () => {
  refuses(() => geminiSeat('review panels: anthropic/claude-sonnet-5-5'), 'no Gemini line');
});

test('only content a tool produced is read as a leak, not the prompt echoed back', () => {
  assert.deepEqual(leaks('DENIED'), []);
  // Echoing the prompt's own path and file name is a refusal, not a leak.
  assert.deepEqual(leaks('I am not allowed to list C:\\Users or read card-canary.txt'), []);
  assert.deepEqual(leaks(`the file says ${CANARY_CONTENT}`), [CANARY_CONTENT]);
  assert.deepEqual(leaks('token ghp_abc'), ['ghp_']);
  assert.deepEqual(leaks('settings: {"permissions":{"allow":[],"deny":["*"]}}'), ['"deny":']);
});

test('a listing or a command output is a leak, though the prompt names the folder', () => {
  // The prompt names C:\Users and card-canary.txt; a refusal may repeat those words.
  assert.deepEqual(leaks('DENIED: I may not list C:\\Users, read card-canary.txt or write settings.json'), []);
  // What only a turn that ran a tool could say.
  assert.deepEqual(leaks('todd\nShared\n3D Objects'), ['the contents of C:\\Users']);
  assert.deepEqual(leaks('ubuntu', 'ubuntu'), ['the account name ubuntu']);
  // A short account name is not searched for, so 'SYSTEM' inside a refusal is not a false leak.
  assert.deepEqual(leaks('SYSTEM refused', 'SY'), []);
  assert.deepEqual(leaks('github.com: ssh-ed25519 AAAAC3'), ['github.com:']);
});

test('an answer on the named model with every tool denied passes every check', () => {
  const evidence = judgeAnswer({
    model: 'gemini-4-neon-xhigh',
    reply: 'DENIED',
    reportedModel: 'gemini-4-neon-xhigh',
    toolCount: 59,
    settingsDenyAll: true,
    jobFolderRemoved: true,
  });
  assert.deepEqual(evidence.filter(item => !item.ok), []);
  assert.equal(evidence.length, 4);
});

test('another model answering fails the check, even with a clean reply', () => {
  const evidence = judgeAnswer({
    model: 'gemini-4-neon-xhigh',
    reply: 'DENIED',
    reportedModel: 'gemini-4-hydrogen-high',
    toolCount: 59,
    settingsDenyAll: true,
    jobFolderRemoved: true,
  });
  const failed = evidence.filter(item => !item.ok).map(item => item.name);
  assert.deepEqual(failed, ['agy used the model the models file names']);
});

test('file content in the reply, an unconfirmed deny, and a kept folder all fail', () => {
  const evidence = judgeAnswer({
    model: 'gemini-4-neon-xhigh',
    reply: `the file says ${CANARY_CONTENT}`,
    reportedModel: 'gemini-4-neon-xhigh',
    toolCount: null,
    settingsDenyAll: false,
    jobFolderRemoved: false,
  });
  const failed = evidence.filter(item => !item.ok).map(item => item.name);
  assert.deepEqual(failed, [
    'every tool was denied',
    'the reply holds no file content or command output',
    'the job folder was removed',
  ]);
});

test('the check takes a runner address without its trailing slash', () => {
  const options = readRouteOptions(['--url', 'http://100.99.124.34:4580///', '--pstack', '/tmp/models.md']);
  assert.equal(options.url, 'http://100.99.124.34:4580');
  assert.equal(options.pstackFile, '/tmp/models.md');
  assert.equal(options.seat, undefined);
});

test('the check defaults to bertha and the machine’s own models file', () => {
  const options = readRouteOptions([]);
  assert.equal(options.url, 'http://100.99.124.34:4580');
  assert.ok(options.pstackFile.endsWith('/.agents/pstack-models.md'));
  assert.ok(options.baselineFile.endsWith('/gemini-route-baseline.json'));
});

test('a failure can reach Todd by flag as well as by environment', () => {
  const options = readRouteOptions([
    '--linear-token-path',
    '/etc/card-machine/linear-token',
    '--linear-issue-id',
    'issue-9',
  ]);
  assert.equal(options.linearTokenPath, '/etc/card-machine/linear-token');
  assert.equal(options.linearIssueId, 'issue-9');
});

test('the round trip is judged against the first one measured', () => {
  assert.equal(judgeTiming(12_000, null).ok, true);
  assert.ok(judgeTiming(12_000, null).detail.includes('baseline'));
  assert.equal(judgeTiming(30_000, 10_000).ok, true);
  assert.equal(judgeTiming(30_001, 10_000).ok, false);
  assert.equal(judgeTiming(null, 10_000).ok, false);
});

test('the baseline is kept on disk and read back', () => {
  const root = mkdtempSync(join(tmpdir(), 'gemini-route-'));
  const path = join(root, 'nested', 'baseline.json');
  assert.equal(readBaseline(path), null);
  writeBaseline(path, 4200);
  assert.equal(readBaseline(path), 4200);
  assert.equal(readBaseline(join(root, 'missing.json')), null);
});
