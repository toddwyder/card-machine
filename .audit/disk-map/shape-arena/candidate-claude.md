# Candidate (claude): D', one confined unit, no nested sandbox

## Pick
D'. The deploy runs `systemd-run --wait --quiet --collect --unit=card-machine-disk-report` with `ProtectSystem=strict`, `ProtectHome=read-only`, `ReadWritePaths=/srv/card-machine/disk-report`, `ProtectKernelTunables`, `ProtectControlGroups`, `InaccessiblePaths=/run/dbus /run/systemd/private`, `CapabilityBoundingSet=CAP_SYS_PTRACE CAP_DAC_READ_SEARCH CAP_CHOWN CAP_SETUID CAP_SETGID CAP_SETPCAP`, `RuntimeMaxSec=900`, `MemoryMax=1G`, `StandardOutput=null`, `StandardError=journal`. ExecStart is node on the release's `scripts/server/disk-report.ts`. du, dumpe2fs and the probes run through `setpriv` (nobody, ambient DAC_READ_SEARCH only, no-new-privs) inside that unit. The namespace is already read-only, `/tmp` included.

## host.ts changes
- After the prune, in its own try that never throws: `execFileSync` with a 960 s timeout, then read `{counted, gap, status}` from the report into `DeployResult.diskReport`.
- No import of disk-report.ts, so a module that fails to load cannot reach `rollBack()`.
- Verbs and sudoers stay unchanged. `ROOT_ENTRIES` gains disk-report.ts.

## Covered
- **Rollback or blocked deploy:** the report runs after the switch and the prune, in a try that cannot throw.
- **Public log:** without `--pipe` the child's output never reaches the Actions log. Paths go only to the journal and the 0640 file.
- **Writes outside the report:** the kernel refuses them, not the code. With D-Bus hidden, the unit cannot ask PID 1 to escape.
- **Deadline:** systemd kills the whole cgroup at 900 s, du included. The JS timeout catches a hung `systemd-run`.

## Not covered
- Signals between processes of the same uid. Root can still signal root processes. `SystemCallFilter=~kill tgkill pidfd_send_signal` would close this, but the probes would then report the filter's refusal.
- The deploy job takes up to 15 minutes longer.

## Rejected
- **A:** root work in the deploy process is confined only by the code. A docker hang stalls the deploy, and a child's stderr reaches the public log.
- **A nested systemd-run sandbox:** it needs D-Bus from inside the confined unit, which is the escape hatch.
