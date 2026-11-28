# A live card session, watched from a browser

This is the record of the live lane in `verify-card-machine` being run as written, on 28 November 2026.
One card was started by pressing **Start** in mission control, watched through two playbooks, lost its
server mid-run, and had every model call read out of its own trace. Nothing here was driven by a script
calling the start function: a card begins only when Todd presses Start.

## What was run

- Card: `JUL-421`, "Verification run: the Run view follows a card session". A scratch card, canceled
  after the run, whose description asks only for a to-do list and forbids touching the repo.
- Machine: this checkout, `card-run-jul-421-1795886589407.service` under `card.slice`.
- Mission control: a spare server on `127.0.0.1:4316` with `RUN_VIEW_SESSION_DIR` at
  `~/.local/state/julia-scratch/verify-session-live/session`, so the real Run view on 4314 was untouched.
- Model: the free Lead model from `~/.config/julia/lead-model`
  (`commandcode/deepseek/deepseek-v4.1-flash` while this ran).

## Timeline

All times UTC, from `scripts/watch-run.mjs` polling `GET /control/api/run-view` every three seconds and
from the watcher's screenshots.

| Time | What the page said |
| --- | --- |
| 17:23:01 | `NOT RUNNING`. Each Ready card offers Start. |
| 17:23:09 | Start pressed in a real Chromium page. The record begins. |
| 17:23:11 | Running, no playbook yet: "The session has not named its playbook yet." |
| 17:23:59 | Stage **Feature**, `step 1 of 7`, tokens climbing. |
| 17:24:16 | `step 2 of 7`. |
| 17:24:43 | `step 4 of 7`. |
| 17:24:50 | Mission control killed. `UNREACHABLE`. |
| 17:25:00 | Mission control back. `REACHABLE AGAIN same run: JUL-421 started 2026-11-28T17:23:09.407Z`, now `step 5 of 7`. |
| 17:25:55 | Stage **Opening a PR**, `step 1 of 3`. The list the session moved on to is a different playbook. |
| 17:26:09 | `NOT RUNNING`, result `finished`, 1,226,244 tokens. |

The run survived the restart with the same `startedAt` and kept working: step 4 before the kill, step 5
after, on the same run. Its picture at `real-session-feature-5-after-restart.png` is the first frame the
returning server served.

The watcher's own summary when it stopped:

```
reads: 307
outages: 1 (survived: yes, same run)
runs: JUL-421 started 2026-11-28T17:23:09.407Z
stages: Feature -> Opening a PR
warnings: burning_fast
shots: 23 in ~/.local/state/julia-scratch/verify-session-live/shots
```

## What the pictures show

- `real-session-idle.png`: nothing running, a Start on each Ready card, `JUL-421` at the top.
- `real-session-feature-4.png`: stage **Feature** as the largest text, `step 4 of 7`, the step list, the
  spend, and no Start button.
- `real-session-feature-5-after-restart.png`: the same run after mission control was killed and restarted,
  one step further on.
- `real-session-opening-a-pr.png`: stage **Opening a PR**, `step 1 of 3`, a different step list.

## Every call's model

`scripts/call-models.mjs` reads the session's own trace, `observability.duckdb`, and walks each call's
parents to the agent that made it:

```
$ node .agents/skills/verify-card-machine/scripts/call-models.mjs \
    ~/.local/state/julia-scratch/verify-session-live/session
  26  commandcode.chat/deepseek/deepseek-v4.1-flash
  26  calls in .../session/observability.duckdb
```

With `--each` the calls are listed in order with the agent that made them, `code-agent` for the card's
own turns and `observational-memory-observer` for the memory pass beside them. Every one of the 26 calls
used the free Lead model, so "each call uses the Lead model" held for a real Start run, which the earlier
record in `run-view-real-run.md` could not show.

## Reproducing it

1. `npx e2e list tests/smoke.e2e.ts` and `npx e2e run tests/smoke.e2e.ts` for the doctor.
2. Start a spare mission control with `RUN_VIEW_SESSION_DIR` at a scratch folder, on a port the real one
   does not use.
3. Put a scratch card in the Ready state whose description asks only for a to-do list, and cancel it as
   soon as Start is accepted.
4. Press its Start in a browser, and run `scripts/watch-run.mjs --base <that server>` before pressing so
   the idle screen is the first frame.
5. Restart the spare server mid-run and confirm `REACHABLE AGAIN same run` with the same `startedAt`.
6. Run `scripts/call-models.mjs <session dir>` at the end.
