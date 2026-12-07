# Card-machine feature map

Match `git diff --name-only origin/main...HEAD` to the current surfaces below. Capture each touched feature's proof. Start reaches the card machine over its Unix socket; `checks/verify-map.ts` refuses a row here that names a file or guide which no longer exists.

| Feature | Source paths | Proof guide |
| --- | --- | --- |
| Mission control and Start | `dashboard/app/page.tsx`, `dashboard/app/start-card.tsx`, `dashboard/app/api/start/route.ts`, `dashboard/tests/start-server.ts`, `e2e.config.ts` | [Mission control](session.md) |
| A card run from Start to a live change | `machine/card-run.ts`, `machine/card-run-server.ts`, `machine/mastra-server.ts`, `dashboard/lib/card-machine.ts`, `scripts/server/units/card-machine-mastra.service` | [Card pipeline](card-pipeline.md) |
| Approval request and answer | `machine/approval.ts`, `machine/linear-card.ts`, `machine/revert.ts`, `dashboard/app/approve/`, `dashboard/app/api/approve/` | [Card pipeline](card-pipeline.md) |
| Verify map checked where it is read | `checks/verify-map.ts` | [CI guards](ci-guards.md) |
| GitHub App credential and sandbox boundaries | `machine/github-app-identity.ts` | [GitHub identity](github-identity-verdict.md) |
| Single role-model reader | `machine/models.ts`, `scripts/check-role-models.ts` | [Models](models-and-harness.md) |
| Linear attachment and GitHub branch lookup | `machine/pull-request-lookup.ts` | [PR lookup](card-pipeline.md) |
| CI and reachability guards | `checks/`, `.dependency-cruiser.ts`, `machine/guards/`, `scripts/check-before-push.ts`, `.github/workflows/ci.yml` | [CI guards](ci-guards.md) |
| Main-only deployment | `.github/workflows/deploy-mission-control.yml`, `scripts/server/units/card-machine-run-view.service` | [Deployment](event-workflows-and-migration.md) |
| No whole-server cleanup | `checks/no-sweeps.ts`, `scripts/server/julia-scratch-tmpfiles.conf` | [Cleanup boundary](server-room-and-cleanup.md) |
| Existing trace inspection utility | `.agents/skills/verify-card-machine/scripts/call-models.ts` | [Trace inspection](traces-and-helpers.md) |

The former stage loop, run view, and subscription quota display are removed. Do not use their former verification procedures.
