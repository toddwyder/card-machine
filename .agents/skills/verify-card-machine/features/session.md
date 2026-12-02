# Card session & Start

The run behind the Run view: a real card Todd starts with Start, and the session that outlives mission control.

## Sub-features

- Idle screen (`Nothing is running right now`) listing Ready cards from Linear with one `Start` button per card
- Pressing `Start` (`POST /control/api/start` with `{ identifier }`) launches one card session and refuses a second with 409 `A card is already running.`
- Start settles the repo a card runs in from the one label its Linear project carries from the `Repo` group: the label names a folder under `/home/ubuntu`, that path goes into the run record beside the machine's own commit, and every stage and the merge work there. A card with no project, a project with no `Repo` label, or a label that is not a plain folder name is refused with 422 naming the card and the reason, before any checkout. The Ready list stays team-scoped and carries no repo; Start re-reads the card through `getCard` so the label is read at the moment of the press.
- While a card runs, the Ready list and `Start` buttons disappear; only the running card panel renders
- The stage heading names the active playbook from the session's to-do list (`Feature`, `Bug fix`, `Opening a PR`, `Babysit`, `Shipping`…)
- The step rail follows the same list: `step N of M`, one `aria-current="step"`, the rest pending, completed, or skipped; switching playbooks replaces the rail while preserving `startedAt`
- Tokens and the dollar estimate climb live without page reload; the heartbeat keeps the run live between model calls
- The session runs in its own systemd unit (`card-run-<card>-<startedAt>`), so restarting mission control does not end the run
- Every call's model is recorded in `<session dir>/observability.duckdb`

## How to get to it (user POV)

Open `/control/`. When idle, press `Start` on a Ready card and stay on the page as the panel tracks the run. Live runs on the server are served by `card-machine-run-view.service` on port `4314`.

## Driving it with e2e

- Test file: `tests/session.e2e.ts` (scripted lane), `.agents/skills/verify-card-machine/scripts/watch-run.ts` (live lane)
- Key landmarks and locators:
  - `screen.getByRole('button', { name: 'Start', exact: true })`, one per Ready card when idle, none while a run is live
  - `screen.getByRole('region', { name: 'The running card' })` (or `'Nothing running'` when idle)
  - `screen.getByRole('heading', { name: 'Feature' })` for the stage heading
  - `text=/step \d+ of \d+/` for the rail counter, and `[aria-label="The running card"] ol[aria-label="The run's N steps"]` for its rows
  - `[aria-current="step"]` for the step in progress
  - `GET /control/api/run-view` for the numbers the screen is showing (`run.stage`, `run.steps`, `run.usage.tokens`)

## Proof

- Scripted: `prepare({ scene: 'running' })`, then `recordSteps('feature', [...])` and `recordSteps('opening-a-pr', ['in_progress'])` under the open page; the stage heading changes, the rail updates to the new playbook's steps, one marker stays current, and `startedAt` does not change. `recordSpend(120000)` shows `120 k tokens` without a reload.
- Live: Todd presses Start in the browser on a real Ready card; `scripts/watch-run.ts` watches the stage and step rail move without disagreeing with the session's to-do list, verifies the same `startedAt` survives a mission control restart, and `scripts/call-models.ts` reads every call's model from `observability.duckdb`.

## Charters

session-steps|web|skeptic|Starting at /control/, verify the Run view never shows a step rail that disagrees with the active run's stage or step count, and never offers a Start button while a card is running.
restart-window|web|skeptic|Starting at /control/, verify the Run view keeps showing the same running card live across refreshes without resetting to idle or inventing a new run.

## Gotchas

- No script starts a card. A card begins only when Todd presses Start on a real Ready card in the browser (`AGENTS.md`); do not create synthetic scratch cards.
- Start reaches real Linear and real `systemd-run`. Load keys with `node scripts/julia-agents.ts -- <command>`; Linear uses a short-lived token, not a long-lived key.
- `readCardSession()` treats a record with no `endedAt` and no heartbeat for 30s as `ended_unknown`. The fixture's heartbeats are static, so a scripted restart proof needs a stand-in rewriting `heartbeatAt` every 2s.
- `npx next start` adds tens of seconds on cold start; start with `node node_modules/next/dist/bin/next start`.
- A live session's trace runs to gigabytes; read it with filtered queries (`scripts/call-models.ts`) rather than loading all spans.
- Model spans carry no agent id; the agent comes from walking parents to the nearest `agent_run` span.
