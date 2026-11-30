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
  '^dashboard/app/api/run-view/route\\.ts$',
  '^dashboard/app/page\\.tsx$',
  '^dashboard/app/run-view\\.tsx$',
  '^dashboard/app/layout\\.jsx$',
  '^dashboard/next\\.config\\.mjs$',
  '^machine/card-run\\.ts$',
];

const SERVER_SERVICES_AND_TIMERS = [
  '^scripts/julia-agents\\.mjs$',
  '^scripts/disk-check\\.ts$',
  '^scripts/update-skills\\.mjs$',
  '^scripts/update-report\\.mjs$',
  // `card-machine-update.timer` runs this from the checkout every five minutes.
  '^scripts/update-mission-control\\.ts$',
];

const CI = [
  '^scripts/check-skill-names\\.mjs$',
  '^scripts/check-skill-versions\\.mjs$',
  '^scripts/check-pstack-pin\\.mjs$',
  '^scripts/check-agent-links\\.mjs$',
  '^scripts/check-no-adr-folder\\.mjs$',
  '^scripts/check-doc-models\\.mjs$',
  '^scripts/check-root-jsx-types\\.ts$',
  '^scripts/check-role-models\\.ts$',
  '^scripts/check-graph-sources\\.mjs$',
  '^scripts/machine-programs\\.ts$',
  '^scripts/check-no-julia-reach\\.ts$',
  '^scripts/check-branch-pr\\.mjs$',
  '^scripts/test-owners\\.ts$',
  '^scripts/check-language-rule\\.ts$',
  '^dashboard/playwright\\.config\\.ts$',
  '^e2e\\.config\\.ts$',
  // The mutation audit workflow runs Stryker with this config.
  '^stryker\\.config\\.mjs$',
];

const WORK_THAT_RUNS_ON_A_CHECKOUT = [
  // Named by path rather than imported: the test runner is handed this reporter file, and
  // julia-agents spawns the token trade as its own command.
  '^scripts/test-owners-playwright\\.ts$',
  '^scripts/linear-token\\.mjs$',
  // The checks an operator runs on this machine, named in package.json.
  '^scripts/check-server-in-use\\.ts$',
  '^scripts/check-agent-brief\\.ts$',
  '^scripts/check-before-push\\.ts$',
  '^dashboard/scripts/quota-live-check\\.mjs$',
  // Named by the browser suite's own webServer command rather than imported.
  '^dashboard/tests/start-server\\.ts$',
  // Named by `.mastracode/hooks.json`, which Mastra runs around a card session: the step report
  // reads and writes the run's record before and after its to-do list is written, and the action
  // record writes the pull requests the session opens.
  '^machine/record-a-step\\.ts$',
  '^machine/record-an-action\\.ts$',
  '^\\.dependency-cruiser\\.ts$',
];

const TEST_FILES = [
  '(?:^|/)[^/]+\\.test\\.(?:mjs|js|ts)$',
  '^tests/[^/]+\\.e2e\\.ts$',
  '^dashboard/tests/[^/]+\\.spec\\.ts$',
];

export const liveEntries = [
  ...START_AND_MISSION_CONTROL,
  ...SERVER_SERVICES_AND_TIMERS,
  ...CI,
  ...WORK_THAT_RUNS_ON_A_CHECKOUT,
  ...TEST_FILES,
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
