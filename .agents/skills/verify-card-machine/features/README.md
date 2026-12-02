# card-machine feature map

Read `git diff --name-only origin/main...HEAD` and match every changed file to its feature(s) below. Exercise each touched feature for real and post the artifact named in its `Proof` section. Test results alone prove nothing.

| Feature | Surface / Route | Source paths | Test / Check | Status |
| --- | --- | --- | --- | --- |
| [Run view](run-view.md) | `/control/` | `dashboard/app/page.tsx`, `dashboard/app/api/run-view/`, `dashboard/lib/run-view.ts` | `tests/run-view.e2e.ts` | tested |
| [Card session & Start](session.md) | `/control/` (`POST /control/api/start`) | `dashboard/app/api/start/route.ts`, `dashboard/lib/card-session.ts`, `dashboard/lib/linear.ts` | `tests/session.e2e.ts`, `dashboard/lib/card-session.test.ts` | tested |
| [Subscription quotas](subscriptions.md) | `/control/` (`GET /control/api/run-view`) | `dashboard/lib/quotas.mjs`, `dashboard/scripts/quota-live-check.mjs` | `tests/run-view.e2e.ts` | tested |
| [Card pipeline & record-driven progression](card-pipeline.md) | `machine/card-run.ts` (`Build → Babysit → Shipping`) | `machine/card-run.ts`, `machine/pull-request-state.ts`, `machine/settings/card-run.json` | `machine/card-run.test.ts`, `machine/pull-request-state.test.ts` | tested |
| [GitHub App identity & verifier-only verdict](github-identity-verdict.md) | GitHub Apps (`todd-card-machine`, `todd-card-verifier`) | `machine/github-app-identity.ts`, `scripts/julia-agents.ts` | `machine/github-app-identity.test.ts`, `scripts/julia-agents.test.ts` | tested |
| [Single pstack models & harness notes](models-and-harness.md) | `~/.agents/pstack-models.md`, `~/home/docs/harness/mastra-code.md` | `dashboard/lib/model-settings.ts`, `scripts/check-role-models.ts` | `dashboard/lib/model-settings.test.ts`, `scripts/check-role-models.test.ts` | tested |
| [Trace pruning & helper records](traces-and-helpers.md) | `observability.duckdb`, `helpers.jsonl`, `run.json` | `machine/card-run.ts` | `machine/card-run-trace-retention.test.ts`, `machine/card-run.test.ts` | tested |
| [Server room gate & end-of-run cleanup](server-room-and-cleanup.md) | Start 503 gate & `finalizeCardRunCleanup` | `scripts/disk-check.ts`, `scripts/check-server-in-use.ts`, `dashboard/lib/card-session.ts`, `machine/card-run.ts` | `dashboard/lib/card-session.test.ts`, `machine/card-run.test.ts` | tested |
| [CI guards (no-regex & no-timer)](ci-guards.md) | `.github/workflows/ci.yml` | `scripts/check-no-regex.ts`, `scripts/check-no-timer.ts`, `.github/workflows/ci.yml` | `scripts/check-no-regex.test.ts`, `scripts/check-no-timer.test.ts` | tested |
| [Event-driven deploy, update report & server migration](event-workflows-and-migration.md) | `.github/workflows/deploy-mission-control.yml`, `update-report.yml` | `.github/workflows/deploy-mission-control.yml`, `.github/workflows/update-report.yml`, `scripts/server-migrate-jul-434.ts` | `scripts/server-migrate-jul-434.test.ts` | tested |
