import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const read = (relativePath: string) => readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');

test('coding standards retain framework rules and the trial retains learning tests', () => {
  const standards = read('CODING_STANDARDS.md');
  assert.match(standards, /official (framework )?docs/i);
  assert.match(standards, /framework map/i);
  assert.match(standards, /framework.*example/i);
  assert.ok(standards.includes('pnpm run guard:reach'));
  assert.match(standards, /reached from a live entry point/);
  assert.match(standards, /built-in feature/i);
  assert.match(standards, /the tdd skill in `\/home\/ubuntu\/home`/);
});

test('CLAUDE.md loads AGENTS.md as the one rulebook', () => {
  const claude = read('CLAUDE.md');
  assert.match(claude, /^@AGENTS\.md$/m);
  assert.ok(claude.split('\n').filter(Boolean).length <= 5, 'CLAUDE.md keeps no rules of its own');
});

test('agent instructions use the trial rulebook and the runbook marks Factory retired', () => {
  const runbook = read('docs/agents/server-runbook.md');
  assert.match(runbook, /GitHub/);
  assert.match(runbook, /retired/i);
  assert.match(runbook, /Todd/);
  assert.doesNotMatch(runbook, /Tick as you go|Finish the card/);
  // The shared rules (poteto-mode, Linear and GitHub, finishing a card) live in home's AGENTS.md;
  // this repo's AGENTS.md sends agents there first and keeps only card-machine's own rules.
  const trial = read('AGENTS.md');
  assert.match(trial, /^Read \/home\/ubuntu\/home\/AGENTS\.md first/m);
  assert.doesNotMatch(trial, /scripts\/scorecard\.mjs|stop-ping/);
  assert.doesNotMatch(trial, /15 minutes with no activity|pauses on a runaway/);
  assert.doesNotMatch(trial, /one \$10 total model budget|Spending is \$0|cost readback above \$0 stops/);
  assert.ok(trial.includes('Cards are stopped for the rebuild'));
  assert.ok(!trial.includes('julia-agents'));
  assert.ok(!trial.includes('machine-programs'));
  assert.ok(!trial.includes('check-agent-brief'));
  assert.ok(trial.includes('checks/no-self-hosted-pr.ts'));
  assert.ok(trial.includes('checks/no-sweeps.ts'));
  assert.ok(read('docs/agents/work-execution.md').includes('historical evidence only'));
  const tracker = read('docs/agents/issue-tracker.md');
  assert.match(tracker, /New Julia and machine cards live.*Linear/i);
  assert.match(tracker, /change status to `Ready` only after Todd says `settled` and launcher admission passes/);
  assert.doesNotMatch(tracker, /Factory's Intake.*current|GitHub issues.*current/i);
});

test('post-build reviewer checks and the plan-answers policy replace stop-and-ask builder gates', () => {
  const standards = read('CODING_STANDARDS.md');
  const checks = [
    'unit tests',
    'integration tests at affected boundaries',
    'end-to-end for the changed journey',
    'a clean browser console',
    'logging good enough to find a root cause',
  ];
  for (const name of checks) assert.ok(standards.includes(name), `CODING_STANDARDS.md must name the reviewer check: "${name}"`);
  const workExecution = read('docs/agents/work-execution.md');
  assert.match(workExecution, /approved plan|plan supplies|agreed seams/i);
  assert.match(workExecution, /park the card|park.*with one line/i);
  assert.match(workExecution, /Never ask Todd for an exception/i);
});

test('this repo keeps only its own skills and no pstack copies', () => {
  const shared = ['tdd', 'teach', 'poteto-mode', 'create-formal-verification-skill', 'maintain-formal-verification-skill'];
  for (const name of shared) {
    assert.equal(existsSync(new URL(`../.agents/skills/${name}`, import.meta.url)), false, `${name} lives in home`);
    assert.equal(existsSync(new URL(`../.claude/skills/${name}`, import.meta.url)), false, `${name} lives in home`);
  }
  assert.ok(existsSync(new URL('../.agents/skills/verify-card-machine/SKILL.md', import.meta.url)));
  assert.equal(existsSync(new URL('../.agents/docs', import.meta.url)), false);
  assert.equal(existsSync(new URL('../skills-lock.json', import.meta.url)), false);
  assert.equal(existsSync(new URL('../.agents/skills/PSTACK-SOURCE.md', import.meta.url)), false);
});
