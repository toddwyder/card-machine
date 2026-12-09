# Card-machine feature map

Match `git diff --name-only origin/main...HEAD` to the current surfaces below. Capture each touched feature's proof. Cards remain stopped throughout the rebuild; these entries do not claim the replacement workflow is running.

| Feature | Source paths | Proof guide |
| --- | --- | --- |
| Stopped Mission control and Start | `dashboard/app/page.tsx`, `dashboard/app/api/start/route.ts`, `dashboard/tests/start-server.ts`, `e2e.config.ts` | [Mission control](session.md) |
| Sealing page and its routes | `dashboard/app/seal/`, `dashboard/app/api/seal/`, `dashboard/lib/seal/`, `scripts/server/secret-zero.ts`, `checks/trust-root.ts` | [Sealing page](sealing-page.md) |
| GitHub App credential and sandbox boundaries | `machine/github-app-identity.ts` | [GitHub identity](github-identity-verdict.md) |
| Single role-model reader | `machine/models.ts`, `scripts/check-role-models.ts` | [Models](models-and-harness.md) |
| Linear attachment and GitHub branch lookup | `machine/pull-request-lookup.ts` | [PR lookup](card-pipeline.md) |
| CI and reachability guards | `checks/`, `.dependency-cruiser.ts`, `machine/guards/`, `scripts/check-before-push.ts`, `.github/workflows/ci.yml` | [CI guards](ci-guards.md) |
| Main-only deployment | `.github/workflows/deploy-mission-control.yml`, `scripts/server/units/card-machine-run-view.service` | [Deployment](event-workflows-and-migration.md) |
| No whole-server cleanup | `checks/no-sweeps.ts`, `scripts/server/julia-scratch-tmpfiles.conf` | [Cleanup boundary](server-room-and-cleanup.md) |
| Existing trace inspection utility | `.agents/skills/verify-card-machine/scripts/call-models.ts` | [Trace inspection](traces-and-helpers.md) |

The former stage loop, run view, and subscription quota display are removed. Do not use their former verification procedures.
