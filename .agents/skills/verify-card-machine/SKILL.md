---
name: verify-card-machine
description: Launch, check, drive, prove, and bug bash Mission control (dashboard/) in card-machine with e2e, including a real card session started from the Start button. Use before claiming a Mission control or Run view change works, when asked to verify or screenshot /control/, to prove a session survives a mission control restart, or to read the model of every call.
---

# Verify card-machine (Mission control)

Read the [e2e skill](/home/ubuntu/home/.agents/skills/e2e/SKILL.md) first (`npx e2e guide` prints it). This skill only says what is true of Mission control. The config is `e2e.config.ts` (target `web`, tests `tests/**/*.e2e.ts`, app command `node dashboard/tests/start-server.ts`).

Two lanes, and a change usually needs both:

- **Scripted lane.** Tests under `tests/` fold a written session record into the screen. Fast, deterministic, no network. Covers every Run view shape and the list moving between playbooks.
- **Live lane.** A card really starts: press Start in a browser on a scratch card, watch the stage and steps move, restart mission control under it, then read every call's model from the session's trace. Slow and paid; the only lane that proves Start, restart survival, and models.

## Launch

Build first: `npm --prefix dashboard run build`. The e2e target runs `node dashboard/tests/start-server.ts` with `PORT=4315` (override with `E2E_PORT`); it writes a fixture session into `dashboard/tests/test-results/flow/`, pins `TZ=UTC` and `RUN_VIEW_NOW`, and starts `next start` at `http://127.0.0.1:4315/control/`. The runner waits for that URL and stops the process after the run.

For the live lane, run your own mission control so the server's own view is untouched:

```bash
cd dashboard
TZ=UTC NODE_ENV=production RUN_VIEW_SESSION_DIR=~/.local/state/julia-scratch/<name>/session \
  node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 4316
```

Start it with `node node_modules/next/dist/bin/next start`, not `npx`: `npx` adds tens of seconds to every cold start and restart.

## Doctor

```bash
npx e2e list tests/smoke.e2e.ts       # loads the config without starting the app; exit 0
npx e2e run tests/smoke.e2e.ts        # starts Mission control, prepares a running scene, opens /control/, pins the banner and running-card region; exit 0
```

`list` failing points to `e2e.config.ts` or dependencies. `run` failing with `APP_ALREADY_RUNNING` means something is already on port `4315`. `smoke.e2e.ts` prepares its own scene, so it passes alone and in a full run; a scene left behind by another file is not a bug. Run Doctor first whenever anything looks off.

## Drive

Live, over an `e2e mcp` server: `open_session`, then `observe`, the verbs, and `locate` before writing any locator (see [e2e mcp](/home/ubuntu/home/.agents/skills/e2e/references/mcp.md)). Scripted: tests under `tests/`, using `screen` for accessible roles and names and `browser` for CSS properties or `prepare(...)` from `dashboard/tests/flow-fixture.ts`. Keep `e2e.config.ts` model-free (`--gateway none`).

When driving a session in the scripted lane, move the record under the open page:

- `prepare({ scene })` sets a whole scene (`running`, `shipping`, `no-todo`, `stuck`, `burning`, `finished`, `stopped`, `ended-unknown`, `idle`, `empty`, `unreadable`; readings `normal`, `low`, `stale`).
- `tests/session.e2e.ts` carries its own `recordSteps(playbook, statuses)` for this: it rewrites the to-do list to that playbook's steps with those statuses, atomically (`state.db.next`, then rename), and refreshes the heartbeat, so the page keeps reading one live run.
- `recordSpend(tokens)` rewrites the token count and heartbeat.

The page polls `/control/api/run-view` every 2s, so wait for the change rather than asserting at once. Assert what the screen says against the API's own numbers, and keep the same `startedAt` across reads to prove it is one run, not a new one.

In the live lane a card begins only when Start is pressed in the browser: no script calls `startCard`, per `AGENTS.md`. Press it with Playwright (`dashboard/node_modules/playwright-core`), on a scratch card in Linear Ready, whose description is itself the script the session should follow (copy the Feature playbook steps into the to-do list, then move to Opening a PR, then stop) and which forbids editing files or pushing. Load the keys with `node scripts/julia-agents.mjs -- <command>` so the server can read Linear. Archive the card when the proof is captured.

## Evidence

Every run writes `.e2e/report.json`. Passing `--trace on` writes `.e2e/results/<test>/trace.md` for passing tests too, `--video` records each attempt, and `app.screenshot('<name>')` saves a named frame. The next `e2e run` clears `.e2e/results/` (Doctor included), so a proof that must outlive later runs uses `--output .e2e/proof/<name>`. A trace's `screen-at-failure.txt` and its `#nN text="..."` dump show the real DOM text; grep it before guessing at a locator.

`.e2e/proof/` is gitignored, so a picture a reviewer has to see in the pull request is copied into the committed proof folder, `dashboard/docs/run-view-proof/`, and named after what it shows (the run record in `dashboard/docs/run-view-session-live.md` is an example).

For the live lane:

- `node .agents/skills/verify-card-machine/scripts/watch-run.ts --base http://127.0.0.1:4316 --session <session dir>` reads the Run view API and the session's own `state.db` on every tick, prints a line when the card, stage, step or tokens change, and prints `MISMATCH` with both sides (exit 1, `verdict: failed`) when the stage or step on screen is not the one the session's to-do list names at that instant. It reads that list itself, matching each item to the playbook step whose words it shares, and never calls the code that draws the page: a page whose stage logic is wrong disagrees with it instead of agreeing with itself. It compares only after two session reads agree, so a list moving under the read cannot fake a failure, and it ends with `comparisons: N (agree …, disagree …)`. When the list names no playbook step at all it prints `NO EXPECTATION` once and compares nothing rather than failing.
- It prints `UNREACHABLE` then `REACHABLE AGAIN same run` across a restart, ending with `outages: N (survived: yes, same run)`.
- Screenshots are opt-in, because a frame is only worth keeping as proof a reviewer must see. `--shots --out <dir>` saves one frame per distinct mismatch; with no `--shots` the watch launches no browser and ends `shots: none`.
- Prove the failing path by breaking the Run view itself, never by faking its answer in the watcher. Change the stage the page derives (`dashboard/lib/run-view.ts`, the line that names the playbook), rebuild `npm --prefix dashboard run build`, restart `next start`, move the session's list to another playbook the way `recordSteps` does, then run the watch: it must print `MISMATCH stage: view=… session=…` and exit 1. Restore the line, rebuild, and the same watch ends `comparisons: N (agree N, disagree 0)` with exit 0.
- A restart or a scripted session only reads as live while the record beats. The fixture writes one heartbeat, so run the watch within 30s of `prepare(...)`; past that it prints `NO SESSION` and waits rather than failing, and a scripted restart proof needs a beating record (rewrite `heartbeatAt` every 2s) or a real session.

Proof standards:
- Drive the built app (`next start`) at `/control/`, never `next dev` and never test-only endpoints for UI state.
- Capture both the action and the resulting state (pressing Start, then the stage and step the run reached; moving the to-do list, then the new stage heading and marker).
- Verify a live run's side effects in its own files (`run.json` for status, tokens, heartbeat; `state.db` for the task list) and the per-call models from its trace, as `scripts/call-models.ts` does.
- Subscription readings on the server are checked against `node dashboard/scripts/quota-live-check.mjs`; a failed reading must render `Reading failed, unknown`.

## Bug bash

`e2e.bugbash.config.ts` (untracked) spreads `e2e.config.ts` and adds `tests/bugbash/**` and a model when a model gateway is configured. Charters live in [features/](features/) using `slug|target|agent|charter` lines. Without a model gateway in `e2e.config.ts`, `e2e explore` cannot run and bug-bash runs are skipped. A finding is a bug only once `tests/bugbash/<slug>.e2e.ts` reproduces it.

## Cleanup

The runner stops the `start-server.ts` process it started, and `close_session` stops any MCP session. Never kill processes by name; find the owner of the port with `ss -ltnp | grep <port>` and kill that pid. Stop a live session's unit (`systemctl --user stop card-run-<card>-<startedAt>`) or let it finish, archive the scratch Linear card, and leave the session folder for the evidence. Before posting, copy the frames a reviewer needs out of `.e2e/proof/` into `dashboard/docs/run-view-proof/`.

## Helpers

- `node dashboard/scripts/quota-live-check.mjs` prints each subscription's raw provider response beside the server reader's output (numbers and status only, no secrets).
- `dashboard/tests/flow-fixture.ts` exports `prepare({ scene, readings })`, `recordSpend(tokens)`, `NOW`, and the fixture file paths. It derives step text from `readPlaybooks()` in `dashboard/lib/run-view.ts`, so it never copies playbook wording.
- `.agents/skills/verify-card-machine/scripts/call-models.ts <session dir | trace file> [--each]` prints the count of finished model calls per `provider/model` and each call's time and agent, reading `observability.duckdb` directly (a long session's trace runs to gigabytes). Exits 1 when there is no finished call.
- `.agents/skills/verify-card-machine/scripts/watch-run.ts` checks the Run view against the session's to-do list, failing on a disagreement (flags `--base`, `--session`, `--out`, `--every`, `--for`, `--shots`), for the live lane and for restart proofs.
