# Shape arena brief

Goal: find out exactly what fills the server's disk, root-only parts included, without giving agents any power beyond reading sizes, through card-machine's own deploy.

Inspect only; change no repo file. Read /home/ubuntu/.t3/worktrees/card-machine/t3-fdc829aa-1b0558c043e32aa1/.audit/disk-map/trace.md in full and, as needed, scripts/server/host.ts in that checkout.

Two shapes are on the table:
- A (hardened, in trace.md): the deploy process itself (root) runs the /proc scan, df, docker system df, writes the report; du/dumpe2fs/probes run in a `systemd-run --wait --pipe` read-only transient unit.
- D': the deploy starts a transient root oneshot (systemd-run, with its own RuntimeMaxSec, MemoryMax, ProtectSystem=strict plus a ReadWritePaths for the report only) that runs the same collector, and the deploy waits for it; du still runs in the nobody+CAP_DAC_READ_SEARCH sandbox.

Write a design note of at most 300 words to <your output path> that picks one, with: what it changes in host.ts, the failure modes it does and doesn't cover (deploy blocked or rolled back, public log leak, writes outside the report, deadline), and what you rejected and why. Output path: /home/ubuntu/.t3/worktrees/card-machine/t3-fdc829aa-1b0558c043e32aa1/.audit/disk-map/shape-arena/candidate-<your model family>.md
