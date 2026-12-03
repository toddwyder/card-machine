# Server room gate & end-of-run cleanup

## Sub-features

- Run room check (`makeRoom` in `machine/card-run.ts`, over `ensureServerRoom` in `scripts/disk-check.ts`): the card run makes room on the server itself, before it opens a checkout, leaving its own card out of the cards in the way. The sweep runs in a child process (`node scripts/disk-check.ts --room --ignore-card <identifier>`), so the run's record beat keeps beating while it works. A server with no room stops the run with the `Room on the server to run a card` failure. Mission control runs no server sweep at all, so Start keeps answering while a card starts.
- End-of-run server cleanup (`finalizeCardRunCleanup` -> `cleanWholeServer` in `machine/card-run.ts`'s `finally` block): removes finished card checkouts and leftovers after every completed or stopped run, logging deletions while excluding its own process ancestry (`scripts/check-server-in-use.ts`)

## How to get to it (user POV)

Press Start in Mission control while the disk is nearly full: Start answers at once and the card either runs after the server makes room for it or stops with the room failure on the Run view. The sweep belongs to the card's own process, never to mission control.

## Driving it with e2e

Headless server feature (no browser screen). Exercise it on the server:

1. Call `makeRoom` with a threshold above current free disk/RAM and confirm it reports the `Room on the server to run a card` failure with the measured free disk GB and available RAM MB, and that it passes `ignoreCards` for the card making room.
2. Press Start on a real card and confirm mission control answers while the card process starts: its own requests keep returning during the run's room check.
3. Capture server state **before** a real run makes its checkout: `ls` of card checkouts in `~/.local/state/julia-scratch`, `systemctl --user list-units 'card-run-*'`, `df -h /`, `free -m`, and the deletion log. Run a real isolated `machine/card-run.ts` invocation that creates a worktree checkout and runs through its `finally` block (with `LINEAR_API_KEY` unset), then capture the same server state and deletion log **after** the run ends.

## Proof

- **Server state before & after:** actual before/after listings of `~/.local/state/julia-scratch` card checkouts, active `card-run-*` units, `df -h /` disk and `free -m` RAM readings, and the deletion log entries written by `cleanWholeServer`, plus the run's stopped record naming the `Room on the server to run a card` failure when there is no room.

## Charters

N/A — headless server feature.

## Gotchas

- The room check runs as its own process, so the card run keeps beating while it sweeps: the beat is an interval on the run's own event loop, and the sweep never touches that loop. Prove it by holding a 1 ms ticker around `makeRoom` and reading its worst gap (`.artifacts/recordings/server-cleanup-2026-12-03/room-check-ticks.ts`): the child path shows a gap in milliseconds, the old in-process path showed one gap of the whole sweep.
- A failed child is reported from what the child printed: a non-zero exit, a spawn error, or unparseable output becomes a room failure carrying the child's stderr tail, so the run stops naming the real cause instead of a bare "no room". The CLI itself exits 0 whenever it printed a `ServerRoomResult`.
- Clean-up when checkout itself fails before entering `try/finally` is out of scope; prove server clean-up on the normal path where a run makes its checkout and ends.
- Never delete `/tmp/mc` (Mastra Code's active signal sockets).
