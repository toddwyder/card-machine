# Single pstack models & harness notes

## Sub-features

- Single models source at `~/.agents/pstack-models.md` read by `dashboard/lib/model-settings.ts` (`readStartModel`, `readCardStageModels`, `readStageModel`) for `build`, `babysit`, `shipping`, and `shipping-verifier`
- Missing file or missing required stage line fails loudly with the exact missing role name and full file path (Start returns HTTP 400 with zero launch calls)
- CI check (`scripts/check-role-models.ts`) rejects any second reader of `pstack-models.md`, any lingering `roles.json` or `lead-model` read, and validates the live/fixture models file
- Harness notes live at `/home/ubuntu/home/docs/harness/mastra-code.md` and are linked in every stage prompt (`harnessDocPath()`)

## How to get to it (user POV)

Edit `~/.agents/pstack-models.md` on the server to configure the model for each stage (`build`, `babysit`, `shipping`, `shipping-verifier`). Press Start in Mission control or run `node scripts/check-role-models.ts`.

## Driving it with e2e

Headless machine feature (no browser screen). Exercise it on the server:

1. Read the live `~/.agents/pstack-models.md` through `readCardStageModels()` and confirm every stage (`build`, `babysit`, `shipping`, `shipping-verifier`) resolves.
2. Call `readCardStageModels` against a temporary file missing one stage line and confirm the error names the missing stage and the file path.
3. Run `node scripts/check-role-models.ts` on the clean checkout (exit 0) and on a scratch checkout with a planted second reader of `pstack-models.md` (exit 1 naming the offending file).
4. Verify `/home/ubuntu/home/docs/harness/mastra-code.md` exists and matches `harnessDocPath()`.

## Proof

- **Server state + command output:** resolved stage map from `~/.agents/pstack-models.md`, error output on a missing stage line, `node scripts/check-role-models.ts` exit 0 clean and exit 1 on a planted second reader, and `stat` / path match of `/home/ubuntu/home/docs/harness/mastra-code.md`.

## Charters

N/A — headless machine feature.

## Gotchas

- Never name specific model IDs in agent-facing docs (`check-doc-models.mjs` fails CI if a doc names one); refer to roles (`build`, `babysit`, `shipping`, `shipping-verifier`) and `~/.agents/pstack-models.md`.
