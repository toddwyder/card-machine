# CI and reachability guards

## Current behavior

- `checks/no-self-hosted-pr.ts` rejects pull-request workflows using a self-hosted runner.
- `checks/no-sweeps.ts` rejects whole-server sweeps and operations outside a run's own units and directory.
- `.dependency-cruiser.ts` requires code to be reached from a live entry point and forbids importing deleted modules.
- `.github/workflows/ci.yml` and `scripts/check-before-push.ts` run the repository checks.
- The `server-tests` CI job runs `node scripts/test-owners.ts --run server`, and the `checks` status fails when it fails.

## Proof

Run `node --test checks/*.test.ts machine/guards/guard.test.ts`, `pnpm run guard:reach`, and `pnpm run check:before-push`. Keep the planted regressions' output: a prohibited operation must fail and the clean control must pass. Run `node scripts/test-owners.ts --plan` to check test discovery after deletions.

On the PR, capture the GitHub Actions jobs and their runner identities. No pull-request workflow may run on the server. Configuration inspection alone does not prove the actual CI job used a hosted runner.
