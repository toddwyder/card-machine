# Pull-request lookup

`machine/pull-request-lookup.ts` uses `@linear/sdk` to read open GitHub PR attachments on a card. A single attached open PR wins. Multiple open attachments refuse rather than choosing one. An incomplete attachment list refuses. Only an empty successful Linear lookup permits a fallback to the checked-out GitHub branch through `gh`.

## Proof

Run `node --test machine/pull-request-lookup.test.ts`. Keep results for attachment preference, duplicate URLs, ambiguity, incomplete pagination, Linear errors, exact branch/worktree fallback, and GitHub failures. Negative tests use fixtures and must not mutate real cards.

A live lookup, if authorized, is read-only. Record the card identifier, returned PR URL, and queried branch without credentials. Do not invoke the removed stage loop or start a card to test lookup.

## Starting a run

`machine/card-run.ts` is the `cardRun` workflow: `prepare` reads the models file and the card's open PRs and refuses a second Start for the same card, `autopilotRoot` starts the Root agent as its own transient unit and waits for it, `awaitDeploy` sleeps until the live revision answers as the merge commit, and `cleanup` copies the run's evidence under `/srv/card-evidence/<run-id>/` with a manifest and stops the run's units. It never deletes a run directory, moves a card, merges a PR, or opens a cleanup session; those belong to the approval and cleanup PRs.

`dashboard/app/api/start/route.ts` (mission control, user `card-view`, no key) forwards a card identifier to `machine/card-run-server.ts` over the Unix socket `/run/card-machine/mastra.sock`, which `card-machine-mastra.service` hosts in the proxy process. Start stays on the mission control page and is the only way a run begins.

## Proof

Run `node --test machine/card-run.test.ts machine/card-run-server.test.ts` and `node --test dashboard/app/api/start/route.test.ts`. Keep results for the refused models file, two open PRs on a card, a duplicate Start, evidence that does not read back, and a deploy that never serves the merge commit. `npx e2e run` proves the page offers a card field and an enabled Start without pressing it.
