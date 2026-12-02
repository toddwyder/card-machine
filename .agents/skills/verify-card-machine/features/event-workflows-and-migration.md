# Event-driven deploy, update report & server migration

## Sub-features

- `.github/workflows/deploy-mission-control.yml`: self-hosted runner workflow triggered on push to `main` replacing `card-machine-update.timer`
- `.github/workflows/update-report.yml`: event-driven `pull_request_target` workflow replacing `julia-update-report.timer`
- `scripts/server-migrate-jul-434.ts`: idempotent landing migration script that resolves the latest GitHub Actions runner release with SHA-256 verification, installs the `main`-only runner hook and `card-machine-run-view.service`, updates `~/.agents/pstack-models.md` and harness docs, and removes retired timers and leftovers

## How to get to it (user POV)

Runs on GitHub Actions (`card-machine-vps` self-hosted runner) when changes land on `main`, and via `node scripts/server-migrate-jul-434.ts` at merge time.

## Driving it with e2e

Headless server/CI feature (no browser screen). Exercise it on the server:

1. Run `resolveLatestRunnerRelease()` against the live GitHub Releases API and verify the resolved tag and SHA-256 checksum.
2. Inspect the live self-hosted runner registration on GitHub (`gh api repos/toddwyder/card-machine/actions/runners`) and confirm `card-machine-vps` is online and its pre-job hook enforces `refs/heads/main`.
3. Run `scripts/server-migrate-jul-434.ts` twice against a disposable root to prove idempotency (both exit 0).

## Proof

- **GitHub + server state:** live GitHub Releases API resolution output, `gh api repos/toddwyder/card-machine/actions/runners` status showing `card-machine-vps` online, and two consecutive exit-0 migration runs on a disposable root.

## Charters

N/A — headless server/CI feature.

## Gotchas

- Never reinstall or stop the live `card-machine-vps` runner or `card-machine-run-view.service` during pre-merge verification; run migration proofs against a disposable root.
