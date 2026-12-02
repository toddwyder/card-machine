# Card pipeline & record-driven progression

## Sub-features

- Fresh git worktree checkout off `origin/main` per card run, with `/home/ubuntu/home/.agents/skills` loaded into each stage session
- Stage sequence `Build → Babysit → Shipping` driven solely by GitHub records (`findBuildPullRequest`, `readPullRequestState`) and never by an agent's reply prose
- One Shipping `FAIL` verdict check run routes back to `Babysit` and a second `Shipping` attempt; a second `FAIL` stops the run
- Card completes (`status: 'finished'`) only when GitHub reports the pull request `merged === true`
- Single stage time limit read from `machine/settings/card-run.json` (`timeLimitMs`)
- Build and Shipping prompts require diff-based feature-map artifact proof; no stop-list guards, turn limits, or prose-matching checks remain

## How to get to it (user POV)

Start a card from Mission control (`/control/`) or invoke `machine/card-run.ts --payload <file>` in an isolated scratch session directory with keys loaded via `node scripts/julia-agents.ts -- ...`.

## Driving it with e2e

Headless machine feature (no browser screen). Exercise it on the server against real GitHub records and a real `card-run` worktree/pipeline:

1. Query `findBuildPullRequest` and `readPullRequestState` with a live `todd-card-machine` installation token against an open PR (e.g. PR 88) and a merged PR (e.g. PR 87).
2. Run `runCardPipeline` with recorded replies and opposite-wording replies backed by live `findBuildPullRequest` / `readPullRequestState` calls, confirming stage transitions follow GitHub state, not prose.
3. Verify `readCardRunSettings()` reads `machine/settings/card-run.json` (`timeLimitMs`) and `order()` / `shippingOrder()` require diff-based feature-map artifacts.

## Proof

- **GitHub state + run record:** captured live `findBuildPullRequest` URL and `readPullRequestState` JSON (`merged`, `verdictConclusion`, `headSha`) from GitHub API alongside `runCardPipeline` `sessions[]` showing identical stage transitions for real and opposite-wording replies, one `FAIL` retrying via `Babysit`, a second `FAIL` stopping, and `merged: true` finishing.
- **Settings record:** `readCardRunSettings()` value matching `machine/settings/card-run.json`.

## Charters

N/A — headless machine feature.

## Gotchas

- Never pass `LINEAR_API_KEY` into a synthetic test run that uses a real card identifier; strip `LINEAR_API_KEY` or use a non-existent identifier like `TEST-0` so real Linear cards stay untouched.
- `findBuildPullRequest` inspects the worktree's checked-out branch and queries GitHub's pulls API using the `todd-card-machine` installation token.
