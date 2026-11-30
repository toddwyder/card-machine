// The PostToolUse hook writes down the actions a to-do list may lag behind, so the Run view can hold
// them against the step the run reported. Each case here runs the hook the way Mastra Code runs it:
// a JSON payload on stdin and RUN_DIR in the environment.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const hook = join(here, 'record-an-action.ts');

const run = (payload: unknown, { dir }: { dir?: string } = {}): { code: number; actions: { at: number; kind: string; summary: string }[] } => {
  const env = { ...process.env };
  delete env.RUN_DIR;
  if (dir) env.RUN_DIR = dir;
  const result = spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), env, encoding: 'utf8' });
  const file = dir ? join(dir, 'actions.jsonl') : '';
  const actions = dir && existsSync(file)
    ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [];
  return { code: result.status ?? -1, actions };
};

const command = (cmd: string) => ({ hook_event_name: 'PostToolUse', tool_name: 'execute_command', tool_input: { command: cmd } });

test('a pull request opened is written down as an action', () => {
  const dir = mkdtempSync(join(tmpdir(), 'record-an-action-'));
  const { code, actions } = run(command('gh pr create --title "fix(run-view): draw the steps" --body-file /tmp/body.md'), { dir });
  assert.equal(code, 0);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'pull_request');
  assert.match(actions[0].summary, /^gh pr create/);
  assert.ok(Number.isFinite(actions[0].at));
});

test('a merge is written down as its own kind, and the command is kept on one line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'record-an-action-'));
  const { actions } = run(command('gh pr merge 45\n  --squash --delete-branch'), { dir });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'pr_merge');
  assert.equal(actions[0].summary, 'gh pr merge 45 --squash --delete-branch');
});

test('other commands write nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'record-an-action-'));
  const { code, actions } = run(command('npm run check:before-push && git push'), { dir });
  assert.equal(code, 0);
  assert.deepEqual(actions, []);
});

test('a session a person opened by hand has no RUN_DIR, so it is left alone', () => {
  const { code, actions } = run(command('gh pr create --fill'));
  assert.equal(code, 0);
  assert.deepEqual(actions, []);
});
