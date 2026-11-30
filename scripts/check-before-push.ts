#!/usr/bin/env node
// Runs every CI check this machine can run without a network account, in the
// same order CI runs them, so a push carries no failure the local machine could
// already see. The two CI-only checks stay named at the end as not run here.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

type Check = { name: string; command: string; args: string[] };

const CHECKS: Check[] = [
  { name: 'Skill names are unique', command: 'node', args: ['scripts/check-skill-names.mjs'] },
  { name: 'Skill version records agree', command: 'node', args: ['scripts/check-skill-versions.mjs'] },
  { name: 'The installed pstack matches its pinned commit', command: 'node', args: ['scripts/check-pstack-pin.mjs'] },
  { name: 'Agent-read files point at paths that exist', command: 'node', args: ['scripts/check-agent-links.mjs'] },
  { name: 'The ADR folder stays retired', command: 'node', args: ['scripts/check-no-adr-folder.mjs'] },
  { name: 'Agent-facing docs name kinds of model only', command: 'node', args: ['scripts/check-doc-models.mjs'] },
  { name: 'Every role names the required model', command: 'node', args: ['scripts/check-role-models.ts'] },
  { name: 'The knowledge graph answers only from tracked paths', command: 'node', args: ['scripts/check-graph-sources.mjs'] },
  { name: 'The machine program list is up to date', command: 'node', args: ['scripts/machine-programs.ts', '--check'] },
  { name: 'No reach into a Julia repository outside this one', command: 'node', args: ['scripts/check-no-julia-reach.ts'] },
  { name: 'Every code file this branch touches is TypeScript', command: 'npm', args: ['run', 'check:language'] },
  { name: 'The maintained TypeScript type checks', command: 'npm', args: ['run', 'check:types'] },
  { name: 'The JSX the root type check compiles has React types', command: 'node', args: ['scripts/check-root-jsx-types.ts'] },
  { name: 'Every code file is reached from a live entry point', command: 'npm', args: ['run', 'guard:reach'] },
];

const CI_ONLY = ['Validate the Renovate configuration (needs the network).', 'Check every branch has an open pull request (needs a GitHub token).'];

function main(): void {
  for (const check of CHECKS) {
    process.stdout.write(`${check.name}… `);
    const result = spawnSync(check.command, check.args, { cwd: ROOT, encoding: 'utf8' });
    if (result.status === 0) {
      process.stdout.write('pass\n');
      continue;
    }
    process.stdout.write('FAIL\n\n');
    process.stdout.write(`${result.stdout ?? ''}${result.stderr ?? ''}\n`);
    process.stdout.write(`Stopped at: ${check.name}. Its own command is \`${check.command} ${check.args.join(' ')}\`.\n`);
    process.exit(1);
  }
  process.stdout.write(`\nAll ${CHECKS.length} checks passed. CI also runs, and this command does not:\n`);
  for (const line of CI_ONLY) process.stdout.write(`  - ${line}\n`);
}

main();
