# Trace and shape: disk report through the deploy

## Goal
Map every GB on `/` of the card-machine VPS, root-only parts included, with no new power for agents beyond reading sizes, reached through card-machine's own deploy.

## Trace (facts, checked 13 Dec 2026)
- ubuntu's only root door: sudoers allows `/usr/local/sbin/card-machine-host` with exactly: deploy, verify, restart|status of two units. Verbs take fixed arguments (scripts/server/host.ts `main`).
- The shim runs a fixed loader that runs the host.ts inside the release `current` names. A merge to main changes what root runs on the next deploy (.github/workflows/deploy-mission-control.yml -> `sudo -n card-machine-host deploy | tee /tmp/card-deploy.json`, stdout parsed as JSON; repo is PUBLIC so stdout reaches a public log).
- host.ts may import siblings only dynamically after the handshake (executors.ts, iron-proxy.ts, secret-zero.ts follow this). Best-effort steps never fail the deploy.
- df: 76.9 GB fs, 68.9 GB used, 7.9 GB free. du as ubuntu: 1m27s over the readable part.
- Experiment: host `setpriv --reuid=65534 --regid=65534 --clear-groups --inh/ambient/bounding = dac_read_search only --no-new-privs` read a 0700 dir of another uid; tee -a, rm, mkdir, touch refused; `kill -s CONT` succeeded (same-session SIGCONT rule), so probes use signal 0.

## Touched code (base 8cff815)
- scripts/server/host.ts:309 `DeployResult`: gains `diskReport` (summary only, numbers, no paths).
- scripts/server/host.ts:641 dynamic-import pattern (`executors.ts`, `iron-proxy.ts`) the new module follows.
- scripts/server/host.ts:655 release prune, inside the deploy's try; the report goes after it, its own try so nothing reaches `rollBack()` at host.ts:606.
- scripts/server/host.ts:680 `main`: verbs unchanged, so the sudoers rule and USAGE are unchanged.
- checks/trust-root.ts:43 `ROOT_ENTRIES`: add scripts/server/disk-report.ts with its reason.
- .github/workflows/deploy-mission-control.yml:31 tees deploy stdout to /tmp/card-deploy.json and the public log; stderr also reaches the log.

## Options for the read path
A. Deploy-time report: deploy writes /srv/card-machine/disk-report.json (root:ubuntu 0640). No new sudo verb. Measuring runs in the setpriv sandbox. Standing power added: none (deploy was already ubuntu's door).
B. New sudo verb `card-machine-host disk`: standing permission; needs a sudoers change, which only a person at the console or a deploy can write, and widens the door.
C. Add measuring to `verify`: verify becomes a minutes-long command; still standing.

## Shape chosen: A
scripts/server/disk-report.ts (dynamic import from deploy after the prune):
DiskReport { measuredAt, filesystem{device,size,used,avail}, countedBytes (one du -x -a over / so hardlinks count once), openDeleted{bytes,files}, gapBytes = used - counted - openDeleted, unreadable[], items[{path,bytes,changed,owner,usedBy[]}] (depth<=1 or >=0.5GB), docker (docker system df -v, run by root), ext4 (dumpe2fs -h in the sandbox), refusals[{attempt,exit,said,refused}] }.
writeDiskReport never throws, prints nothing on stdout, returns a short summary into DeployResult.diskReport.

## Revision after cross-family review (gpt-6.2-sol)
Review named option D (deploy queues a sandboxed systemd oneshot that publishes the report) and holes in A: setpriv leaves /tmp and nobody-owned files writable; stderr of the deploy reaches the PUBLIC Actions log; a dynamic import failure could reach the rollback; no deadline; ENOSPC.

D rejected as a separate shape: the open-file/service map needs /proc/<pid>/fd of every process, which needs ptrace access (CAP_SYS_PTRACE), not CAP_DAC_READ_SEARCH, so a read-only oneshot cannot produce done-check item 1 ("whether a running service or open file uses it") without granting more than reading. And an async report has nobody waiting on it; the deploy summary is how anyone learns it ran.

Shape A, hardened (final):
- du, dumpe2fs and the refusal probes run via `systemd-run --wait --pipe --quiet --collect` with -p User=nobody -p Group=nogroup -p AmbientCapabilities=CAP_DAC_READ_SEARCH -p CapabilityBoundingSet=CAP_DAC_READ_SEARCH -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=read-only -p PrivateNetwork=yes -p RuntimeMaxSec=1800 -p MemoryMax=1G -p Nice=19 (NOT DynamicUser: it implies PrivateTmp, which hides /tmp from du). Whole FS read-only in that namespace, so no write anywhere even where nobody owns a file.
- Root (host process) keeps only: df, the /proc scan, stat for owners, `docker system df -v`, and the atomic write of the report (tmp + chown/chmod 0640 + rename).
- Nothing about the report on stdout or stderr: on failure the host prints one fixed line to stderr ("disk report failed; reason is in the report") and the reason goes into the report file only. The dynamic import itself is inside the try.
- Gap accounting: openDeleted counted; mount-hidden files and ext4 metadata named as the residual, dumpe2fs gives journal/metadata size.
