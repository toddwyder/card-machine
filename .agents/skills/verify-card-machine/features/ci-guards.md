# CI guards (no-regex & no-timer)

## Sub-features

- `scripts/check-no-regex.ts` (`npm run check:no-regex`): AST check via the TypeScript compiler API rejecting any PR diff that adds or swaps a regex literal or `RegExp` call (`No regex. Find another way.`), holding zero regexes itself
- `scripts/check-no-timer.ts` (`npm run check:no-timer`): AST/structure check rejecting any PR diff that adds or swaps a `setTimeout`/`setInterval` call, systemd `.timer`/`[Timer]`, or GitHub Actions `schedule:` (`Use an event. A timer needs Todd's OK.`), holding zero regexes itself
- Both checks run on every non-docs pull request in `.github/workflows/ci.yml` (`web` job)

## How to get to it (user POV)

Runs automatically in GitHub Actions on every pull request, or locally with `NO_REGEX_BASE=origin/main npm run check:no-regex` and `NO_TIMER_BASE=origin/main npm run check:no-timer`.

## Driving it with e2e

Headless CI feature (no browser screen). Exercise it on real git history and real GitHub Actions:

1. Run `NO_REGEX_BASE=409e658~1 NO_REGEX_HEAD=409e658 node scripts/check-no-regex.ts` and confirm exit 1 rejecting the regex lines added in `409e658`.
2. Run `NO_TIMER_BASE=c0e129d~1 NO_TIMER_HEAD=c0e129d node scripts/check-no-timer.ts` and confirm exit 1 rejecting `card-machine-update.timer` and `setTimeout` added in `c0e129d`.
3. Push a temporary test branch that swaps one existing regex for a different regex, open a PR, capture GitHub Actions' failing `web` job output naming the swapped line, then close the PR and delete the branch.

## Proof

- **Command output + GitHub Actions state:** verbatim outputs and exit codes on `409e658` and `c0e129d` against their parents, plus the real GitHub Actions CI run URL and failing log naming the swapped regex line on the temporary branch (and confirmation that the test PR is closed and branch deleted).

## Charters

N/A — headless CI feature.

## Gotchas

- Always close temporary test PRs and delete their remote branches right after capturing CI output so `check-branch-pr.mjs` stays green.
