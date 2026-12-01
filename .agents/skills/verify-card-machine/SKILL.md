---
name: verify-card-machine
description: Launch, check, drive, prove, and bug bash Mission control (dashboard/) in card-machine with e2e, and prove headless changes (scripts, git hooks, server jobs, the runner) with control-cli. Use before claiming any Mission control or card-machine change works, when verifying or screenshotting /control/, when running a bug bash, or when proving CLI/runner behavior.
---

# Verify card-machine

Read the `e2e` skill in `/home/ubuntu/home/.agents/skills/e2e/SKILL.md` first (`npx e2e guide <topic>` prints the installed package's copy). This skill only says what is true of `card-machine`. The config is `e2e.config.ts` (target `web`, tests `tests/**/*.e2e.ts`, app command `node dashboard/tests/start-server.ts`, single worker, and `agents.default.model` wired to the configured OpenAI-compatible provider reading `COMMANDCODE_API_KEY` / `CMD_API_KEY` at runtime).

Two UI lanes plus one headless lane:

- **Scripted lane (UI).** Tests under `tests/` fold a written session record into `/control/`. Fast, deterministic, no network. Covers Run view shapes, subscription bars, and the session step rail moving between playbooks.
- **Live lane (UI).** A real card Todd starts from the Start button in the browser, watching the stage and steps move, verifying restart survival, and reading per-call models from the session's trace. Slow and paid; the only lane that proves Start, restart survival, and live models.
- **Headless lane (`control-cli`).** Proves changes to anything without a screen (scripts, git hooks, server jobs, the card runner) using repeatable terminal harnesses, deterministic waits, and before/after transcripts.

## Launch

Build first: `npm --prefix dashboard run build`. The e2e target runs `node dashboard/tests/start-server.ts` with `PORT=4315` (override with `E2E_PORT`); it writes a fixture session into `dashboard/tests/test-results/flow/`, pins `TZ=UTC` and `RUN_VIEW_NOW`, and starts `next start` at `http://127.0.0.1:4315/control/`. The runner waits for that URL and stops the process after the run.

For the live lane against a separate Mission control instance (leaving `card-machine-run-view.service` on port `4314` untouched):

```bash
cd dashboard
TZ=UTC NODE_ENV=production RUN_VIEW_SESSION_DIR=~/.local/state/julia-scratch/<name>/session \
  node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 4316
```

Start it with `node node_modules/next/dist/bin/next start`, not `npx`: `npx` adds tens of seconds to every cold start and restart.

## Doctor

```bash
npx e2e doctor                        # checks Node, config, Chromium, and model config; exit 0
npx e2e list tests/smoke.e2e.ts       # loads the config without starting the app; exit 0
npx e2e run tests/smoke.e2e.ts        # starts Mission control, prepares a running scene, opens /control/, pins the banner and running-card region; exit 0
```

To also verify the model endpoint is reachable, load keys first:

```bash
node scripts/julia-agents.mjs -- npx e2e doctor --check-model
```

`list` failing points to `e2e.config.ts` or dependencies. `run` failing with `APP_ALREADY_RUNNING` means something is already on port `4315`. `smoke.e2e.ts` prepares its own scene, so it passes alone and in a full run. Run Doctor first whenever anything looks off.

## Drive

Live UI, over an `e2e mcp` server: `open_session`, then `observe`, the verbs, and `locate` before writing any locator (topic `mcp`). Scripted UI: tests under `tests/`, using `screen` for accessible roles and names, `agent.act` / `agent.assert` when exercising user flows with the configured model (loaded via `node scripts/julia-agents.mjs -- ...`), and `browser` for CSS properties or `prepare(...)` from `dashboard/tests/flow-fixture.ts`.

When driving a session in the scripted lane, move the record under the open page:

- `prepare({ scene, readings })` sets a whole scene (`running`, `shipping`, `no-todo`, `stuck`, `burning`, `finished`, `stopped`, `ended-unknown`, `idle`, `empty`, `unreadable`; readings `normal`, `low`, `stale`).
- `tests/session.e2e.ts` carries `recordSteps(playbook, statuses)` to rewrite the to-do list atomically (`state.db.next`, then rename) and refresh the heartbeat, so the page keeps reading one live run.
- `recordSpend(tokens)` rewrites the token count and heartbeat.

The page polls `/control/api/run-view` every 2s, so wait for the change rather than asserting at once. Assert what the screen says against `/control/api/run-view`, and keep the same `startedAt` across reads to prove it is one run, not a new one.

In the live lane, a card begins only when Todd presses Start on a real Ready card in the browser — never via a script calling `startCard`, and never on a synthetic scratch card (`AGENTS.md`). Watch the live run with `.agents/skills/verify-card-machine/scripts/watch-run.ts` and read per-call models with `.agents/skills/verify-card-machine/scripts/call-models.ts`. Load keys with `node scripts/julia-agents.mjs -- <command>` so the server can reach Linear and model providers.

## Headless changes (control-cli)

For anything without a screen — a script in `scripts/`, a git hook, a server job, or the card runner in `machine/` — follow `/home/ubuntu/home/.agents/skills/control-cli/SKILL.md`:

1. **Before-and-after transcripts.** Capture the failing or baseline terminal transcript before the change (`before.txt`) and the passing transcript after the change (`after.txt`) under the run's Evidence directory (below).
2. **Harness choice.** This server has `tmux` (`/usr/bin/tmux`, tmux 3.4); use a named `tmux` session (`tmux new-session -d -s "$SESSION" -- <command>`, `tmux capture-pane -pt "$SESSION"`, `tmux send-keys`) for interactive CLIs or long-running processes. Where `tmux` is unavailable, `control-cli` falls back to a short PTY script (Python `pty.openpty()` / `select`, Node, or Expect).
3. **Deterministic waits.** Wait for concrete output patterns, prompts, or process exit codes rather than bare sleeps; if a sleep is unavoidable, explain why in the transcript.
4. **Cleanup.** Kill any `tmux` session (`tmux kill-session -t "$SESSION"`), temporary directory, or background process you started after saving transcripts to the Evidence directory. Never send credentials or destructive commands into a controlled session.

## Evidence

Keep all lasting proof for one run and one agent in **one named directory inside the project** (already gitignored under `.e2e/proof/`):

```text
.e2e/proof/<run-or-card>/<agent>/
├── e2e/      # passed via --output .e2e/proof/<run-or-card>/<agent>/e2e (report.json, results/, traces, screenshots)
└── cli/      # control-cli before/after transcripts and headless command captures (e.g. before.txt, after.txt)
```

For example, a builder proving `JUL-431` writes e2e output to `--output .e2e/proof/JUL-431/builder/e2e` and `control-cli` transcripts to `.e2e/proof/JUL-431/builder/cli/`; an independent verifier writes to `.e2e/proof/JUL-431/verifier/e2e` and `.e2e/proof/JUL-431/verifier/cli/`.

- `e2e` clears `.e2e/results/` on every run (Doctor included), so lasting proof must use `--output .e2e/proof/<run-or-card>/<agent>/e2e`.
- Pass `--trace on` to keep `trace.md` for passing tests too, and `app.screenshot('<name>')` for named frames.
- Drive the built app (`next start`) at `/control/`, never `next dev` and never test-only endpoints for UI state.
- Verify a live run's side effects in its own files (`run.json` for status, tokens, heartbeat; `state.db` for the task list) and the per-call models from its trace (`scripts/call-models.ts`).
- Check subscription readings on the server against `node dashboard/scripts/quota-live-check.mjs`; a failed reading must render `Reading failed, unknown`.

## Bug bash

`e2e.bugbash.config.ts` (untracked) spreads `e2e.config.ts`, adds `tests/bugbash/**` to the glob, and defines the `skeptic` and `fuzzer` personas using `e2e.config.ts`'s configured `agents.default.model` with `maxSteps: 40`, `maxModelCalls: 40`, and app-specific `context` (fixture data is deterministic, no sign-in, never press Start on a live production instance). Charters live in [features/](features/) using `slug|target|agent|charter` lines (topic `bug-bash`). Run explorers with keys loaded via `node scripts/julia-agents.mjs -- npx e2e explore '<charter>' --config e2e.bugbash.config.ts --agent <persona> --max-steps 3 --output .e2e/proof/<run-or-card>/<agent>/bugbash/<slug>`. Confirm `run.explore` in `report.json` executed the mapped charter (not `aborted` and not a generic survey). A finding is a bug only once `tests/bugbash/<slug>.e2e.ts` reproduces it.

## Cleanup

The runner stops the `start-server.ts` process it started, and `close_session` stops any MCP session. Never kill processes by name; find the owner of a stuck port with `ss -ltnp | grep <port>` and kill that pid. Kill any `tmux` session or temporary PTY helper started for `control-cli`, and remove untracked `e2e.bugbash.config.ts` when done. Stop a live session's unit (`systemctl --user stop card-run-<card>-<startedAt>`) only if it was your own test instance; never touch Todd's live run. **Keep `.e2e/proof/<run-or-card>/<agent>/` intact** — cleanup must never delete the proof directory.

## Helpers

- `node dashboard/scripts/quota-live-check.mjs` prints each subscription's raw provider response beside the server reader's output (numbers and status only, no secrets).
- `dashboard/tests/flow-fixture.ts` exports `prepare({ scene, readings })`, `recordSpend(tokens)`, `NOW`, and the fixture file paths. It derives step text from `readPlaybooks()` in `dashboard/lib/run-view.ts`, so it never copies playbook wording.
- `.agents/skills/verify-card-machine/scripts/call-models.ts <session dir | trace file> [--each]` prints the count of finished model calls per provider/model and each call's time and agent, reading `observability.duckdb` directly. Exits 1 when there is no finished call.
- `.agents/skills/verify-card-machine/scripts/watch-run.ts` checks the Run view against the session's to-do list, failing on a disagreement (flags `--base`, `--session`, `--out`, `--every`, `--for`, `--shots`), for the live lane and for restart proofs.
