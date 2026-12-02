# Server room gate & end-of-run cleanup

## Sub-features

- Start resource gate (`ensureServerRoom` in `scripts/disk-check.ts`, wired into `startCard` in `dashboard/lib/card-session.ts` and `dashboard/app/api/start/route.ts`): reclaims scratch space first and refuses Start with HTTP 503 when free disk or available RAM stays below threshold
- End-of-run server cleanup (`finalizeCardRunCleanup` -> `cleanWholeServer` in `machine/card-run.ts`'s `finally` block): removes finished card checkouts and leftovers after every completed or stopped run, logging deletions while excluding its own process ancestry (`scripts/check-server-in-use.ts`)

## How to get to it (user POV)

Press Start in Mission control when disk or RAM is low (receives HTTP 503 with measured free disk/RAM), or watch the server's scratch checkouts, systemd card units, disk/RAM, and deletion log before and after a card run finishes.

## Driving it with e2e

Headless server feature (no browser screen). Exercise it on the server:

1. Call `ensureServerRoom` (and `startCard`) with a threshold above current free disk/RAM and confirm it attempts cleanup and refuses with HTTP 503 reporting actual free disk GB and available RAM MB with zero launch calls.
2. Capture server state **before** a real run makes its checkout: `ls` of card checkouts in `~/.local/state/julia-scratch`, `systemctl --user list-units 'card-run-*'`, `df -h /`, `free -m`, and the deletion log. Run a real isolated `machine/card-run.ts` invocation that creates a worktree checkout and runs through its `finally` block (with `LINEAR_API_KEY` unset), then capture the same server state and deletion log **after** the run ends.

## Proof

- **Server state before & after:** actual before/after listings of `~/.local/state/julia-scratch` card checkouts, active `card-run-*` units, `df -h /` disk and `free -m` RAM readings, and the deletion log entries written by `cleanWholeServer`, plus the HTTP 503 refusal payload from the low-room gate.

## Charters

N/A — headless server feature.

## Gotchas

- Clean-up when checkout itself fails before entering `try/finally` is out of scope; prove server clean-up on the normal path where a run makes its checkout and ends.
- Never delete `/tmp/mc` (Mastra Code's active signal sockets).
