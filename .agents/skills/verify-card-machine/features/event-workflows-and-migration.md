# Main-only Mission control deployment

`.github/workflows/deploy-mission-control.yml` runs on a push to main or manual dispatch, on the server runner. It fetches anonymously, verifies and checks out the triggering commit, installs dependencies, builds the dashboard, and restarts only `card-machine-run-view.service`. Its verification compares the served build ID with `.next/BUILD_ID` and records deployment metadata.

## Proof

Before merge, run `node --test checks/*.test.ts` and inspect the workflow triggers. Capture actual PR job runner identities to prove no PR code ran on the server.

After merge, capture the successful deployment run, `.artifacts/mission-control-build.json`, checkout head, matching built/served build IDs, and active runner and mission control service states. Check the journal for unexpected kills. HTTP 200 without a matching build ID is insufficient.

Do not deploy by hand, stop the runner, reinstall it, or run retired migration procedures during pre-merge verification.
