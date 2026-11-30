# Card session

The run behind the Run view: a card that Todd starts with Start, the session that outlives mission control.

## Sub-features

- Start on a Ready card (`POST /control/api/start` with `{ identifier }`) begins one session and refuses a second with 409 `A card is already running.`
- While a card runs, the Ready cards and their Start buttons are gone; the idle screen offers one Start per Ready card.
- The stage is the playbook the session's to-do list has moved on to (`Feature`, `Opening a PR`, `Shipping`…), named from `/home/ubuntu/home/.agents/skills/poteto-mode/playbooks/`.
- The step rail follows the same list: `step N of M`, one `aria-current="step"`, the rest pending, completed, or skipped. When the list moves to another playbook the whole rail is replaced.
- Tokens and the dollar estimate climb as calls finish; the heartbeat keeps the run live between them.
- The session runs in its own systemd unit (`card-run-<card>-<startedAt>`), so restarting mission control does not end the run.
- Every call's model is recorded in the session's trace (`<session dir>/observability.duckdb`), priced per call.

## How to get to it (user POV)

Open `/control/`, press Start on a Ready card, stay on the page. Live runs locally start from your own mission control on a spare port; the server's is `card-machine-run-view.service` on `4314`.

## Driving it with e2e

- Test file: `tests/session.e2e.ts` (scripted lane), `scripts/watch-run.ts` (live lane)
- Key landmarks and locators:
  - `screen.getByRole('button', { name: 'Start', exact: true })`, one per Ready card, none while a run is live
  - `screen.getByRole('region', { name: 'The running card' })`
  - `screen.getByRole('heading', { name: 'Feature' })` for the stage; its font size is larger than the run title
  - `text=/step \d+ of \d+/` for the rail, and `browser.locator('[aria-label="The running card"] ol[aria-label="The run\'s N steps"]')` for its rows
  - `[aria-current="step"]` for the step in progress
  - `GET /control/api/run-view` for the numbers the screen is showing (`run.stage`, `run.steps`, `run.usage.tokens`)

## Proof

- Scripted: `prepare({ scene: 'running' })`, then `recordSteps('feature', [...])` and `recordSteps('opening-a-pr', ['in_progress'])` under the open page; the stage heading changes, the rail goes from 8 rows to 10, one marker stays current, and `startedAt` does not change. `recordSpend(120000)` shows `120 k tokens` without a reload.
- Live: press Start in the browser, watch the stage and step change as the session's to-do list moves (the watch fails if the page disagrees, and takes a screenshot only with `--shots` as proof a reviewer must see), restart mission control, watch the same `startedAt` come back live, and read every call's model.

## Charters

session-steps|web|skeptic|Verify the Run view never shows a step rail that disagrees with the session's to-do list, and never shows Start while a card is running.
restart-window|web|skeptic|Verify the Run view after a mission control restart shows the same run still live, not an ended run and not a new one.

## Gotchas

- No script starts a card. A card begins only when Start is pressed in the browser (`AGENTS.md`), so a live proof needs a browser and a scratch Ready card. Give the scratch card a description that is the script to follow and forbids editing files or pushing, then archive it.
- Start reaches real Linear and real `systemd-run`. Keys come from `node scripts/julia-agents.mjs -- <command>`; Linear is reached with a short-lived token, there is no long-lived key.
- A restart only reads as survival while the record beats: `readCardSession()` treats a record with no `endedAt` and no heartbeat for 30s as `ended_unknown`. The fixture's heartbeats are static, so a scripted restart proof needs a stand-in rewriting `heartbeatAt` every 2s.
- `npx next start` takes tens of seconds to come back; start with `node node_modules/next/dist/bin/next start` and give a restart proof at least a minute of watching.
- A live session's trace runs to gigabytes; read it with filtered queries (`scripts/call-models.ts`) rather than loading spans.
- Model spans carry no agent id. The agent comes from walking parents to the nearest `agent_run` span.
