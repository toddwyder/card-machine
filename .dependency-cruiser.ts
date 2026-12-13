// Every code file in this repository must be reached from a live entry point: Start,
// mission control, the server's services and timers, or CI. A file nothing reaches is
// dead weight from an old workflow, and this rule names it so the pull request fails.
//
// The entries below are the files those live paths load first. A live path that names a
// file by string instead of importing it (a runner spawned by path, a reporter handed to
// a test runner) lists that file here too, marked as such.
//
// Planted guard fixtures and the vendored skills under .agents are not product code and
// sit outside the rule. Tests count as entries because the test runner discovers them.

import type { IConfiguration } from 'dependency-cruiser';

const START_AND_MISSION_CONTROL = [
  '^dashboard/app/api/start/route\\.ts$',
  '^dashboard/app/seal/route\\.ts$',
  '^dashboard/app/api/seal/route\\.ts$',
  '^dashboard/app/api/seal/key/route\\.ts$',
  '^dashboard/app/page\\.tsx$',
  '^dashboard/app/layout\\.jsx$',
  '^dashboard/next\\.config\\.mjs$',
];

// PR 1 deletes the old stage loop. These files stay because later PRs in the rebuild
// name them (models in PR 4, the Linear/gh lookup in PR 9, App keys in PR 7); until
// then no live path imports them.
const MIGRATION_FILES = [
  '^machine/models\\.ts$',
  '^machine/pull-request-lookup\\.ts$',
  '^machine/github-app-identity\\.ts$',
];

const CI = [
  '^scripts/check-skill-names\\.mjs$',
  '^scripts/check-agent-links\\.ts$',
  '^scripts/check-doc-models\\.mjs$',
  '^scripts/check-root-jsx-types\\.ts$',
  '^scripts/check-role-models\\.ts$',
  '^scripts/check-no-julia-reach\\.ts$',
  '^scripts/check-branch-pr\\.mjs$',
  '^checks/no-self-hosted-pr\\.ts$',
  '^checks/no-sweeps\\.ts$',
  '^checks/lockfiles\\.ts$',
  '^checks/units\\.ts$',
  '^checks/trust-root\\.ts$',
  '^checks/service-health\\.ts$',
  '^checks/no-secrets\\.ts$',
  '^scripts/test-owners\\.ts$',
  '^scripts/check-language-rule\\.ts$',
  '^scripts/check-no-regex\\.ts$',
  '^scripts/check-no-timer\\.ts$',
  '^dashboard/playwright\\.config\\.ts$',
  '^e2e\\.config\\.ts$',
  // The mutation audit workflow runs Stryker with this config.
  '^stryker\\.config\\.mjs$',
];

// The server's own services, run by path from the units under scripts/server/units.
// card-machine-mastra.service starts the proxy, which mints the tokens a run unit uses.
const SERVER_SERVICES = [
  '^machine/agent-host\\.ts$',
  '^machine/mastra-server\\.ts$',
  '^machine/unit-runner\\.ts$',
];

const WORK_THAT_RUNS_ON_A_CHECKOUT = [
  // Named by path rather than imported: the test runner is handed this reporter file.
  '^scripts/test-owners-playwright\\.ts$',
  // The checks an operator runs on this machine, named in package.json.
  '^scripts/check-before-push\\.ts$',
  '^scripts/server/doctor\\.ts$',
  '^scripts/server/provision-host\\.ts$',
  '^scripts/server/install-units\\.ts$',
  // One-way and run by hand exactly once, so nothing imports it: named in package.json.
  '^scripts/server/lockdown\\.ts$',
  // The deploy's first step, named by path from .github/workflows/deploy-mission-control.yml.
  '^scripts/server/deploy-checkout\\.ts$',
  // Run by path by the deploy, which starts it and the confined unit it measures in; never imported.
  '^scripts/server/disk-report\\.ts$',
  // Started by path from card-machine-github-minter.service: a unit, not an import, reaches it.
  '^scripts/server/github-minter\\.ts$',
  // Run by path, by hand until Start is wired: one card, one session, one run folder.
  '^machine/launcher\\.ts$',
  // The route check, run by hand or as the last step of a card run, named rather than imported.
  '^checks/gemini-route\\.ts$',
  // Named by the browser suite's own webServer command rather than imported.
  '^dashboard/tests/start-server\\.ts$',
  // The relay on Todd's laptop: Todd starts it by hand there, so no checkout reaches it.
  '^scripts/gemini-relay/relay\\.ts$',
  '^\\.dependency-cruiser\\.ts$',
];

const TEST_FILES = [
  '(?:^|/)[^/]+\\.test\\.(?:mjs|js|ts)$',
  '^tests/[^/]+\\.e2e\\.ts$',
  '^dashboard/tests/[^/]+\\.spec\\.ts$',
];

export const liveEntries = [
  ...START_AND_MISSION_CONTROL,
  ...MIGRATION_FILES,
  ...CI,
  ...SERVER_SERVICES,
  ...WORK_THAT_RUNS_ON_A_CHECKOUT,
  ...TEST_FILES,
];

// Every module PR 1 removes. An import of one of these is a caller the deletion missed,
// so the guard fails even if the file still exists in a half-applied checkout.
const deletedModules = [
  'machine/card-run\\.ts',
  'machine/pull-request-state\\.ts',
  'dashboard/lib/card-session\\.ts',
  'dashboard/lib/ping\\.ts',
  'dashboard/lib/linear\\.ts',
  'dashboard/lib/model-settings\\.ts',
  'dashboard/lib/run-view\\.ts',
  'dashboard/lib/run-view-server\\.ts',
  'dashboard/app/run-view\\.tsx',
  'dashboard/lib/model-prices\\.js',
  'dashboard/lib/models\\.js',
  'dashboard/scripts/quota-live-check\\.mjs',
  'scripts/server-in-use\\.ts',
  'scripts/check-server-in-use\\.ts',
  'scripts/disk-check\\.ts',
  'scripts/disk-reclaim\\.ts',
  'scripts/stale-worktrees\\.ts',
  'scripts/in-use\\.ts',
  'scripts/deletion-log\\.ts',
  'scripts/process-group\\.mjs',
  'scripts/update-report\\.mjs',
  'scripts/run-update-report\\.ts',
  'scripts/check-agent-brief\\.ts',
  'scripts/linear-cli\\.ts',
  'scripts/linear-token\\.mjs',
  'scripts/julia-agents\\.ts',
  'scripts/update-mission-control\\.ts',
  'scripts/server-migrate-jul-434\\.ts',
  'scripts/replay-run\\.ts',
  'scripts/machine-programs\\.ts',
  'scripts/anthropic-releases\\.mjs',
  'scripts/check-no-adr-folder\\.mjs',
];

const plantedFixtures = '^machine/guards/fixtures/';

// A declaration file is types the compiler reads, never code that runs, so a live path cannot
// reach it the way it reaches a module. `dashboard/types/css-modules.d.ts` names a stylesheet's
// class names for the component that imports it.
const declarations = '\\.d\\.ts$';

export default {
  forbidden: [
    {
      name: 'no-code-outside-a-live-entry-point',
      severity: 'error',
      comment:
        'Every code file is reached from Start, mission control, a server service or timer, or CI. A file nothing reaches belongs to a workflow that is gone.',
      from: { path: liveEntries },
      to: {
        path: '\\.(?:mjs|js|jsx|ts|tsx)$',
        // An entry point is the start of a live path, not a stop along one.
        pathNot: [plantedFixtures, declarations, '^node_modules/', ...liveEntries],
        reachable: false,
      },
    },
    {
      name: 'no-import-of-a-deleted-module',
      severity: 'error',
      comment:
        'PR 1 removes the old machine. Nothing may import a deleted stage-loop, sweep, update-report, brief, Linear CLI, key-wrapper, deploy or guard module.',
      from: {},
      to: {
        path: `^(?:${deletedModules.join('|')})$`,
      },
    },
    {
      name: 'no-non-package-json',
      severity: 'error',
      comment: 'Every imported npm package must be declared in package.json so Renovate tracks it.',
      from: {},
      to: {
        dependencyTypes: ['npm-no-pkg', 'npm-unknown'],
      },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: {
      path: [
        '^\\.[^/]+/',
        '\\.artifacts/',
        '\\.next/',
        '\\.e2e/',
        '^graphify-out/',
        '^\\.agents/',
        '^dashboard/next-env\\.d\\.ts$',
        plantedFixtures,
      ],
    },
    combinedDependencies: true,
  },
} satisfies IConfiguration;
