---
name: verify-card-machine
description: Verify Mission control, retained machine utilities, CI guards, and deployment by exercising the features a diff touches and capturing their evidence. Use before claiming a card-machine change works or when checking /control/.
---

# Verify card-machine

Cards are stopped for the rebuild. Mission control displays that state and a disabled Start button. The Start endpoint returns HTTP 503 and starts nothing. Do not launch a real card to verify this build. The workflow and read-only run view arrive in later rebuild PRs.

## Match the diff to proof

1. Run `git diff --name-only origin/main...HEAD`.
2. Match changed files to [features/README.md](features/README.md).
3. Read each touched feature's proof instructions. Capture the command, exit status, and observed result, not just a claim that tests passed.
4. Put evidence on the PR. Distinguish local proof, GitHub CI results, and post-merge deployment observations. Do not claim the replacement machine runs before it exists.

## Headless checks

Run from the worktree, not the serving checkout:

```sh
node scripts/test-owners.ts --plan
node scripts/check-agent-links.ts
npm run check:types
npm run guard:reach
```

Use each feature's targeted tests as well. Keep transcripts under `.e2e/proof/<verification>/<agent>/cli/` or the rebuild's designated evidence directory. Keep credentials out of transcripts and use no personal GitHub login. Tests must not mutate real Linear cards.

## Mission control

Read `/home/ubuntu/home/.agents/skills/e2e/SKILL.md` before driving the app. Build with `npm --prefix dashboard run build`. The model-less `e2e.config.ts` launches `node dashboard/tests/start-server.ts` on `E2E_PORT` (default 4315). Leave the serving `card-machine-run-view.service` on port 4314 untouched.

Check the heading, stopped message, and disabled Start button. Confirm repeated POST requests to `/control/api/start` return 503 with `cache-control: no-store` and create no process or card run. Capture the screen and response bodies. Never start a card as a verification shortcut.

## Server boundaries

Use read-only process and service snapshots for pre-merge proof. Deployment runs on main pushes or manual dispatch, never on pull requests. Verify the exact deployed commit and served build after merge; HTTP 200 alone is not deployment proof. Do not stop the runner, sweep the server, delete unrelated worktrees, or remove `/tmp/mc`.

Close only the e2e sessions and processes created by your verification. Record failures with their actual command and output.
