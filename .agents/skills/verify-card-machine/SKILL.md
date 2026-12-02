---
name: verify-card-machine
description: Launch, check, drive, prove, and bug bash Mission control (dashboard/) and the card-machine runner (machine/, scripts/, workflows) by exercising every feature a diff touches and capturing its named artifact. Use before claiming any card-machine change works, when verifying or screenshotting /control/, when running a bug bash, or when proving headless runner, CI guard, or server behavior.
---

# Verify card-machine

Read the `e2e` skill in `/home/ubuntu/home/.agents/skills/e2e/SKILL.md` first (`npx e2e guide <topic>` prints the installed package's copy). This skill states what is true of `card-machine` as it now runs: record-driven stage progression (`Build → Babysit → Shipping`), GitHub App identities (`todd-card-machine` and `todd-card-verifier`), one models file (`~/.agents/pstack-models.md`), resource-gated Start and end-of-run cleanup, AST/structure CI guards, and event-driven server workflows. Step reports (`record-a-step`), action hooks (`record-an-action`), stop-list guards, `roles.json`, and `lead-model` files are removed.

## Artifact-first proof rule

Every card run (Build and Shipping's independent verifier) proves each feature its change touches by reading its diff against `main`:

```bash
git diff --name-only origin/main...HEAD
```

1. Match every changed file against the `Source paths` column of [features/README.md](features/README.md).
2. Open each matched feature file and exercise that feature for real on the server or live surface as the file specifies.
3. Capture the **artifact** the feature's `Proof` section names: a run record (`run.json`, `helpers.jsonl`), a GitHub state (PR, check run, CI job output), a Mission control screen/screenshot, or a server state (systemd units, checkouts, disk/RAM, deletion log). **Test results alone prove nothing.**
4. **Build** posts every exercised feature and its observed artifact on the pull request before finishing `Opening a PR`.
5. **Shipping's independent verifier** (`shipping-verifier`) exercises the same touched features itself and passes its own `{ feature, artifact }` entries to `post_verdict_check`, which refuses any verdict without an artifact for every judged feature.

Skip browser testing unless the diff touches Mission control's screen (`dashboard/app/`, `dashboard/lib/run-view.ts`, `dashboard/lib/quotas.mjs`, or `tests/*.e2e.ts`).

## Lanes

- **Scripted lane (UI).** `e2e` tests under `tests/` fold a written session record into `/control/`. Covers Run view shapes, subscription bars, and the idle/running screen. Config is `e2e.config.ts` (`target: web`, `node dashboard/tests/start-server.ts`, single worker, configured paid model loaded via `node scripts/julia-agents.ts -- ...`).
- **Live lane (UI).** A real card Todd starts from the Start button in the browser, verifying stage progression, restart survival, and per-call models from `observability.duckdb`.
- **Headless lane (`control-cli` / server).** Proves changes to `machine/`, `scripts/`, and `.github/workflows/` by exercising each touched feature for real on this server and keeping before/after transcripts, records, GitHub states, and server snapshots under `.e2e/proof/<run-or-card>/<agent>/cli/`.

## Launch

For UI proofs, build first: `npm --prefix dashboard run build`. The e2e target runs `node dashboard/tests/start-server.ts` with `PORT=4315` (override with `E2E_PORT`) and starts `next start` at `http://127.0.0.1:4315/control/`.

For a separate live Mission control instance (leaving `card-machine-run-view.service` on port `4314` untouched):

```bash
cd dashboard
TZ=UTC NODE_ENV=production RUN_VIEW_SESSION_DIR=~/.local/state/julia-scratch/<name>/session \
  node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 4316
```

Start it with `node node_modules/next/dist/bin/next start`, not `npx`.

## Doctor

For UI changes:

```bash
npx e2e doctor
npx e2e list tests/smoke.e2e.ts
npx e2e run tests/smoke.e2e.ts
node scripts/julia-agents.ts -- npx e2e doctor --check-model
```

For headless machine changes:

```bash
node scripts/test-owners.ts --plan
npm run check:types
npm run guard:reach
```

## Drive

- **UI features:** see [Run view](features/run-view.md), [Card session & Start](features/session.md), and [Subscription quotas](features/subscriptions.md). Live UI uses `e2e mcp` (`open_session`, `observe`, `locate`); scripted UI uses `prepare({ scene, readings })` and `recordSpend(tokens)` from `dashboard/tests/flow-fixture.ts`. The page polls `/control/api/run-view` every 2s.
- **Headless machine features:** run from a fresh disposable checkout under `/home/ubuntu/.local/state/julia-scratch/`, use `tmux` or direct repeatable Node/CLI commands with deterministic waits, and capture before/after artifacts to `.e2e/proof/<run-or-card>/<agent>/cli/`. When running repository tests with credentials loaded via `node scripts/julia-agents.ts`, verify real Linear cards remain untouched.

## Evidence

Keep all lasting proof for one run and one agent in **one named directory inside the project** (gitignored under `.e2e/proof/`):

```text
.e2e/proof/<run-or-card>/<agent>/
├── e2e/      # passed via --output .e2e/proof/<run-or-card>/<agent>/e2e (report.json, traces, screenshots)
└── cli/      # headless transcripts, run.json/helpers.jsonl snapshots, GitHub check/PR/CI captures, server state
```

- `e2e` clears `.e2e/results/` on every run, so lasting UI proof must use `--output .e2e/proof/<run-or-card>/<agent>/e2e` with `--trace on`.
- Verify a run's side effects in its real stores: `run.json`, `helpers.jsonl`, `observability.duckdb`, GitHub PR and check-run API responses, CI job logs, and server `systemctl`/disk/checkout state.

## Bug bash

`e2e.bugbash.config.ts` (untracked) spreads `e2e.config.ts`, adds `tests/bugbash/**`, and defines `skeptic` and `fuzzer` personas using `e2e.config.ts`'s configured model. Charters live in [features/](features/) using `slug|target|agent|charter` lines. Run with `node scripts/julia-agents.ts -- npx e2e explore '<charter>' --config e2e.bugbash.config.ts --agent <persona> --max-steps 3 --output .e2e/proof/<run-or-card>/<agent>/bugbash/<slug>`.

## Cleanup

The e2e runner stops its own `start-server.ts` process, and `close_session` stops any MCP session. Never kill processes by name; find the owner of a stuck port with `ss -ltnp | grep <port>` and kill that pid. Kill any `tmux` session or temporary checkout you created under `~/.local/state/julia-scratch/`, close any temporary test PRs and delete their branches once CI output is captured, and remove untracked `e2e.bugbash.config.ts`. **Keep `.e2e/proof/<run-or-card>/<agent>/` intact.**

## Helpers

- `node dashboard/scripts/quota-live-check.mjs` prints each subscription's raw provider response beside the server reader's output (numbers and status only, no secrets).
- `dashboard/tests/flow-fixture.ts` exports `prepare({ scene, readings })`, `recordSpend(tokens)`, `NOW`, and fixture paths.
- `.agents/skills/verify-card-machine/scripts/call-models.ts <session dir | trace file> [--each]` reads per-call models directly from `observability.duckdb`.
- `.agents/skills/verify-card-machine/scripts/watch-run.ts` checks the Run view against the active run record for the live lane and restart proofs.
