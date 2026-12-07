# Pull-request lookup

`machine/pull-request-lookup.ts` uses `@linear/sdk` to read open GitHub PR attachments on a card. A single attached open PR wins. Multiple open attachments refuse rather than choosing one. An incomplete attachment list refuses. Only an empty successful Linear lookup permits a fallback to the checked-out GitHub branch through `gh`.

## Proof

Run `node --test machine/pull-request-lookup.test.ts`. Keep results for attachment preference, duplicate URLs, ambiguity, incomplete pagination, Linear errors, exact branch/worktree fallback, and GitHub failures. Negative tests use fixtures and must not mutate real cards.

A live lookup, if authorized, is read-only. Record the card identifier, returned PR URL, and queried branch without credentials. Do not invoke the removed stage loop or start a card to test lookup.

## Starting a run

`machine/card-run.ts` is the `cardRun` workflow: `prepare` reads the models file, records each card's starting state, moves it to In Progress, takes the admission and refuses a second Start for the same card; `autopilotRoot` starts the Root agent as its own transient unit and waits for it; `awaitDeploy` sleeps until the live revision answers as the merge commit; `cleanup` copies the run's evidence under `/srv/card-evidence/<run-id>/` with a manifest and stops the run's units; `awaitApproval` moves the card to UAT, sends the operator the approval request through the configured channel, and suspends. The run ends when the request goes out. The answer either completes the card, or puts the note on it, opens a revert PR for the merge, and returns the card to the state it was taken from. It never deletes a run directory, merges a PR, or opens a cleanup session; the cleanup session belongs to its own PR.

## The approval channel

`machine/approval.ts` reads one line from `/home/ubuntu/.agents/approval-channel`: `run-log` (the default, which writes the request into the run's store) or `file <directory>`. The setting is read when a request goes out, so a change redirects the next request. The request holds a one-time token, stored only as a hash in `<run-id>/store/approval.json`; `claimApproval` refuses a used token, a wrong token, and a decision that is not approve or reject. `machine/card-run-server.ts` serves `POST /workflow-runs/<run-id>/resume`, and mission control's `/control/approve` page (with `/control/api/approve`) is where the operator's Approve and Reject buttons land. A run waiting for an answer still counts as live, so a second Start hands back the same suspended run.

`dashboard/app/api/start/route.ts` (mission control, user `card-view`, no key) forwards a card identifier to `machine/card-run-server.ts` over the Unix socket `/run/card-machine/mastra.sock`, which `card-machine-mastra.service` hosts in the proxy process. Start stays on the mission control page and is the only way a run begins.

## Proof

Run `node --test machine/card-run.test.ts machine/card-run-server.test.ts machine/approval.test.ts machine/linear-card.test.ts machine/revert.test.ts dashboard/app/api/start/route.test.ts dashboard/app/api/approve/route.test.ts`. Keep results for the refused models file, two open PRs on a card, a duplicate Start, evidence that does not read back, a deploy that never serves the merge commit, a request answered once, a rejection that reverts and returns the card, a revert that cannot be made, a used or wrong token, and a second Start while a run waits for an answer. `npx e2e run` proves the page offers a card field and an enabled Start without pressing it.
