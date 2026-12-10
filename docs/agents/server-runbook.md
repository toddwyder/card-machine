# Julia server runbook

Linear holds cards and requirements. GitHub holds code, pull requests, and CI. Mastra Factory is retired; do not use it as a server route.

## Authority

Todd's latest card decision controls server changes. Ask Todd only for an indispensable account action, spending beyond the card cap, or a household product decision.

Do not restore `julia-agent`, the old learning helper, the retired build service, the former root control deployment, or the old machine kept at tag `old-machine-final`. Do not repeat the completed one-time vault bootstrap.

## Agent commands

The shared key wrapper and the Linear CLI are gone with the old machine. Commands run as the Unix user that owns them, and credentials come from that service's systemd credentials, never from a file another user can read and never from a wrapper on `PATH`. Never print credentials, OAuth links or codes, pairing material, or raw credential-bearing subprocess output.

## Starting a card

Cards are stopped for the rebuild (Todd, 4 Dec). Start stays on mission control but says cards are stopped and starts nothing. The old stage runner is gone: `machine/launcher.ts` is how a card starts, run by hand with `--run-dir` until Start is wired to it. A run is one stock Mastra Code session told to follow pstack on the card, and the launcher keeps only the thread and its unit in `run.json`, so a crash continues the same thread.

There is no Run view in this build. PR 9 adds the workflow for Start and PR 11 adds the read-only Run view.

## Mission control

There is no separate dashboard service anymore. `julia-dashboard.service`, its update, watchdog and sweep timers, and the folder under `/home/ubuntu/julia-dashboard` are gone. Mission control is served by `card-machine-run-view.service` from this checkout (see below).

A merge to main is the whole deploy. `.github/workflows/deploy-mission-control.yml` runs on the self-hosted runner, fetches main anonymously (both repositories are public), installs both lockfiles, builds `dashboard/`, installs `scripts/server/units/card-machine-run-view.service` as the user unit, and restarts it. It runs only on a push to main or by hand, so no pull-request code reaches the runner that holds the machine's checkout and services. There is no update timer, no update report, and nobody pulls, builds or restarts anything by hand.

## Merging a mission control pull request

Merging is the whole step: `gh pr merge <number> --squash --match-head-commit <head>`. GitHub deletes the branch itself when the pull request lands, because `delete_branch_on_merge` is on in this repository and in `julia-next`; that is what keeps `check-branch-pr` green on main.

The merge starts `.github/workflows/deploy-mission-control.yml`. The workflow moves `/home/ubuntu/card-machine` onto the merged commit, installs each tree from its lockfile, builds `dashboard/`, installs the unit file, restarts `card-machine-run-view.service`, and calls the deploy failed unless `http://127.0.0.1:4314/control` answers within 30 seconds. It never stops or restarts the GitHub Actions runner, and it touches no other service and deletes nothing. If the build fails, the last good page keeps serving until a later merge fixes main; the failed run names its own step in the Actions log.

Mission control is served from this checkout, `/home/ubuntu/card-machine`, and from nowhere else.

## Scratch and daily maintenance

Throwaway copies use `~/.local/state/julia-scratch` by default. The user tmpfiles configuration `~/.config/user-tmpfiles.d/julia-scratch.conf` only creates the folder; it never removes anything inside it, because tmpfiles decides by a folder's own time, which does not change when a file inside is edited. The repository holds that file as `scripts/server/julia-scratch-tmpfiles.conf`, and installing it is the one step needed on a new server:

```sh
install -D -m 0644 scripts/server/julia-scratch-tmpfiles.conf ~/.config/user-tmpfiles.d/julia-scratch.conf
```

A card's cleanup session owns every deletion in the scratch folder. It reads its own run's evidence and removes only that run's `card-<run-id>-*` worktrees and directory. No timer, disk check or server-wide sweep deletes anything, and machine code never stops another unit. The stock `systemd-tmpfiles-clean.timer` still runs daily for its own rules; the user configuration above opts the scratch folder out.

User lingering is enabled, so user timers continue without a login. Inspect them with `systemctl --user list-timers --all`, and inspect the stock cleanup with `journalctl --user -u systemd-tmpfiles-clean.service`.

### The Run view service

`card-machine-run-view.service` serves the Run view Todd opens at `https://ovh.tail91f394.ts.net/control`, from `dashboard/` on port 4314. It is a user unit, enabled, and restarts itself every five seconds if it stops. `scripts/server/units/card-machine-run-view.service` is the copy the deploy installs, and `tailscale serve` maps the path to `http://127.0.0.1:4314/control` (the address needs the `/control` suffix, because the app serves its own base path).

### Every service comes back by itself

The repository holds every unit this machine runs under `scripts/server/units/`: mission control's unit, `card-machine-mastra.service`, and the GitHub runner's drop-in `actions.runner.toddwyder-card-machine.card-machine-vps.service.d/override.conf`. Each one sets `Restart=always`, `RestartSec=5`, `StartLimitIntervalSec=60`, `StartLimitBurst=5`, a `MemoryMax`, `LimitCORE=1` and `MemorySwapMax=0` (no core file and no swap for a service that will hold secrets in memory; the limit is 1 because the host pipes cores to apport and the kernel aborts a piped dump only at a limit of 1; the host half is `card-machine-host deploy` turning swap off, see `ensureNoSwap` in `scripts/server/host.ts`). A killed service is back within five seconds; a service that fails on every start is restarted every five seconds for ever, never reaching `failed`, so the start limit is the other half of the promise: five starts in a minute is a crash loop, not a deploy, and systemd stops it and says `Start request repeated too quickly`. `checks/units.ts` reads those files and fails a service that drops any of those settings, so the promise is checked in CI rather than remembered.

A unit parked by its start limit stays `failed` until somebody runs `systemctl reset-failed <unit>`. That is deliberate: a crash loop has to be seen, not survived. `pnpm run server:doctor` names such a unit, and a deploy that restarts one fails loudly instead of turning the loop green.

Install them with one run from a checkout, `pnpm run server:units`. It writes the runner override with sudo (removing the older `restart.conf` and `user-bus.conf` drop-ins it replaces), writes and restarts the user unit for mission control, and installs `card-machine-mastra.service`, starting it only once `machine/mastra-server.ts` is in that checkout.

`card-builder.slice` caps what the machine's own builds may use; the units above carry their own caps because they run outside it.


### `/tmp/mc` belongs to Mastra Code and is never deleted

Mastra Code keeps its cross-process signal sockets under `/tmp/mc`, one of them the lease socket
that says which process owns a thread, and it keeps the socket of a run that is still going
(`@mastra/code-sdk/dist/utils/signals-pubsub.js:5`). The stock `/tmp` rule removes anything there
older than 30 days and the boot pass clears the directory, so on 13 November a cleanup that deleted
`/tmp/mc` aborted every run in progress: the lease lookup failed, and the memory step reported it as
`Processor "observational-memory" stopped the run: Agent execution was aborted`, which is not what
it looked like. `/etc/tmpfiles.d/mastracode.conf` excludes the folder from every cleanup rule; the
repository holds that file as `scripts/server/mastracode-tmpfiles.conf` and installing it is the one
step needed on a new server:

```sh
sudo install -D -m 0644 scripts/server/mastracode-tmpfiles.conf /etc/tmpfiles.d/mastracode.conf
```

`systemd-tmpfiles --cat-config | grep tmp/mc` shows the exclusion is in force. No cleanup script of
ours may remove `/tmp/mc` either: an idle folder is safe, a running session's folder is not, and
telling them apart means finding its sockets in use.

## Mastra Code's trace store

Mastra Code opens its trace store once, at startup, and DuckDB lets one process write a file. The
stock install keeps one store, `~/.local/share/mastracode/observability.duckdb`, and a session that
starts while another holds it gets no tracing at all, silently, for its whole life
(`@mastra/code-sdk/dist/index.js:323`), so its tokens and cost are never recorded and the card priced
from it reads unknown. Run one traced session at a time; a session started while another is open is
the one that loses its rows. `MASTRA_APP_DATA_DIR` moves the store with the rest of the data.

Mastra Code's store prunes rows when a session opens (14 days, at most 50 000 rows a table), and DuckDB keeps the pages those rows used, so the file only grows: on 26 November it held 13.2 GB after eleven days, about 1.2 GB a day, and it was the measurement behind JUL-417's disk growth. Two facts follow. Deleting the store is not code's job: a person takes the machine quiet and removes it only when no process holds it open and it is over `MASTRACODE_TRACE_MAX_MB`, because deleting a file a session holds frees nothing until that session exits. And `observability.localTracing` in `~/.local/share/mastracode/settings.json` switches the store off entirely; it is `false` on this server, so a session started from now on records no local traces.

Reading a trace file by hand needs a DuckDB client. `@mastra/duckdb` is a dev dependency of this
repository, so the repo root has one:

```sh
node -e "const {DuckDBInstance}=require('@duckdb/node-api');..."
```

Four facts that cost failed runs on 30 October: `connection.runAndReadAll(sql).getRowsJS()` returns rows as arrays, not objects (`getRowObjectsJson` does not exist on the reader); values come back as `BigInt`, so `Number()` them before arithmetic; `duckdb_tables().estimated_size` is a row count, not bytes, so measure payloads with `sum(length(cast(column as varchar)))`; and `octet_length` is not implemented for `VARCHAR` here, so cast first. A connection holds a file's lock until it is closed, so close the connection and then the instance.

## GitHub boundaries

Todd's personal GitHub login is absent from the server. Use the machine's GitHub App installation token for authorized repository operations and keep authentication material inside its trusted process. Cards remain stopped during the rebuild. Evidence and notes belong on the rebuild branch and pull request.

## The runner's own GitHub identity

The runner is a GitHub App named **Julia Runner**, slug `julia-runner`, id `5561742`, installed on `julia-next` only. Its credentials came from GitHub's manifest flow on 1 November 2026 and sit in `/home/ubuntu/.config/julia-runner` at 0600 in a 0700 directory.

- `app.json` holds the app id, client id and client secret.
- `private-key.pem` holds the App's private key.
- `installation.json` holds installation `177375308`.
- `setup-status.json` holds the four steps of the setup run.

GitHub granted it checks write, statuses write, pull requests write, contents write and metadata read. Anything it opens is authored `julia-runner[bot]`: pull request 399 was the first, on `runner/identity-proof`.

To act as the runner, sign an RS256 JWT with `private-key.pem` (issuer is the app id, expiry within ten minutes), trade it for an installation token at `POST /app/installations/177375308/access_tokens`, and call the API with that token. A personal token cannot do this: `POST /check-runs` answers 403 for one.

The page that created the App was a one-off script, never a service. It ran on 1 November 2026, wrote these four files and stopped; nothing on the server starts it, and its code lived only in the closed pull request 398.

## Update notifications (retired)

The update report and its `pull_request_target` workflow are gone with the old machine; GitHub pull-request checks are the record now. The ntfy topic named in `/home/ubuntu/.config/julia-runner/ntfy.json` remains for the runner's own alerts. On ntfy.sh the topic name works as a password: anyone who knows it can read the alerts and post to it. It stays in that file and is never written in the repository.

Join the topic on a new device by reading the name from that file on the server, then:

- Desktop Chrome: open `https://ntfy.sh/<topic>` and allow notifications when the browser prompts you.
- Android: install the ntfy app and subscribe to `<topic>` on `ntfy.sh`.

To verify delivery after subscribing, post a test message from the server:

```sh
curl -H "Title: Julia update test" -d "Test notification from Julia." "$(jq -r '.server + "/" + .topic' /home/ubuntu/.config/julia-runner/ntfy.json)"
```
