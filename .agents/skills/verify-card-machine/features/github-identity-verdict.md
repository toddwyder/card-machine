# GitHub App identity & verifier-only verdict

## Sub-features

- Local protected keys loader (`scripts/julia-agents.ts`) supplies `GITHUB_APP_PRIVATE_KEY` and `GITHUB_VERIFIER_PRIVATE_KEY` (no 1Password dependency on start)
- Mandatory two-key gate (`extractAndScrubGitHubCredentials`): missing either or both keys stops `machine/card-run.ts` immediately, writes `run.json` with `status: 'stopped'` naming the exact missing key(s), and makes zero git/worktree calls
- Separate installation tokens: `todd-card-machine` gets `checks: read` (cannot post check runs); only `todd-card-verifier` gets `checks: write`
- `post_verdict_check` is registered exclusively on the `shipping-verifier` subagent (never on `poteto-agent` or Build/Babysit)
- `post_verdict_check` requires non-empty `artifacts` (`{ feature, artifact }[]`) and embeds them in the `card-verifier/verdict` check run output; verdicts without artifacts are rejected

## How to get to it (user POV)

Runs automatically inside `machine/card-run.ts` whenever a card starts. Keys are loaded via `node scripts/julia-agents.ts -- ...`.

## Driving it with e2e

Headless machine feature (no browser screen). Exercise it on the server:

1. Run `machine/card-run.ts --payload <file>` with `GITHUB_VERIFIER_PRIVATE_KEY` withheld (and `LINEAR_API_KEY` unset) and inspect the written `run.json` and exit code.
2. Mint a real installation token for `todd-card-machine` and verify its GitHub permissions (`checks: read`) and bot login; inspect `cardSubagents(...)` for Shipping showing `poteto-agent` has zero extra tools and `shipping-verifier` holds `post_verdict_check`.
3. Call `buildVerdictCheckPayload` with empty `artifacts: []` (confirming refusal) and with populated `artifacts` (confirming formatted `## Artifacts` check-run payload).

## Proof

- **Run record:** `run.json` from a real `machine/card-run.ts` invocation with one key withheld showing `status: "stopped"`, `worktree: null`, and `failure.check` naming only the missing key.
- **GitHub API state:** live installation token mint response for `todd-card-machine` (installation id and `checks: read` scope) and `card-verifier/verdict` payload structure requiring `artifacts`.

## Charters

N/A — headless machine feature.

## Gotchas

- Never print raw private keys, JWTs, or installation tokens into transcripts or PR comments; log only installation IDs, app IDs, permission keys, and error messages.
- Strip `LINEAR_API_KEY` when running synthetic missing-key invocations so `commentStop` never writes to a real Linear card.
