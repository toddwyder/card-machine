# Julia server runbook

Linear holds cards and requirements. GitHub holds code, pull requests, and CI. Mastra Factory is retired; do not use it as a server route.

## Authority

Todd's latest card decision controls server changes. Ask Todd only for an indispensable account action, spending beyond the card cap, or a household product decision.

Do not restore `julia-agent`, the old learning helper, the retired build service, the former root control deployment, or the old machine kept at tag `old-machine-final`. Do not repeat the completed one-time vault bootstrap.

## Agent commands

Run commands that need Julia credentials through this wrapper from the repository root:

```sh
node scripts/julia-agents.ts -- <command> [args...]
node scripts/julia-agents.ts --refresh
```

The wrapper reads `/home/ubuntu/.config/julia-agents/keys.json` (mode `0600` in a `0700` folder owned by `ubuntu`) and never calls 1Password on a normal start. Run `node scripts/julia-agents.ts --refresh` to rewrite that file from 1Password via `/home/ubuntu/.config/julia-agents/service-account-token` and `scripts/julia-agents.env` when a key changes. It then runs the command through `scripts/linear-token.mjs`, which trades the "Julia controller" app's client pair for a Linear access token at the start of every run and passes it as `LINEAR_API_KEY` in the form `Bearer <token>`, so no long-lived Linear key sits on the machine. Never print credentials, OAuth links or codes, pairing material, or raw credential-bearing subprocess output.

## Starting a card

A card begins when Todd presses Start on it in mission control's Run view, and nowhere else. No script starts one. He types the card key (`JUL-<number>`) and picks the Lead model; `dashboard/app/api/start/route.ts` reads the card from Linear and hands it to `dashboard/lib/card-session.ts`, which launches one Mastra Code session for it.

The session runs `machine/card-run.ts` in a systemd user unit of its own (`systemd-run --user --unit=<card> --collect --slice=card.slice`), so restarting mission control does not end a card with it. Its instructions are the poteto-mode skill in `/home/ubuntu/home` loaded at start, and its model is the Lead model picked in mission control, which `dashboard/lib/model-settings.ts` keeps in `~/.config/julia/lead-model` and `~/.config/julia/lead-role-models.md`; the default is used until someone saves a pick. The session never decides what a card needs.

The run works in a detached checkout of its own under the scratch folder, made from `origin/main`
as GitHub has it at the press: `machine/card-run.ts` fetches `origin` before it adds the worktree,
so a merge made on GitHub reaches the next run without anyone pulling on the server.

Start writes one record per run to `.artifacts/run-view/run.json` under the repository (`RUN_VIEW_SESSION_DIR` moves it). The record holds the card, its thread, its to-do list, tokens, the start time, a heartbeat every two seconds and the end time. A record with no end time and a heartbeat under 30 seconds old is a card that is running; that record is the only list of running cards on this machine, and both the Run view and the disk check read it. Read it by hand with `cat .artifacts/run-view/run.json`.

`docs/agents/machine-programs.md` names every program that starts a card or carries a stage, and `node scripts/machine-programs.ts --check` fails a pull request that changes one without updating the list. Run `node scripts/machine-programs.ts --write` and commit the list with the change.

## The dashboard service

There is no dashboard service anymore. `julia-dashboard.service`, and its update, watchdog and
sweep timers are gone, and so is the folder under `/home/ubuntu/julia-dashboard`. The Run view Todd
opens is served by `card-machine-run-view.service` (see below).

The update report no longer runs from that folder. `julia-update-report.timer` starts
`scripts/run-update-report.ts` from this repository every two minutes, and that runner watches the
update pull requests of `toddwyder/home`, `toddwyder/card-machine` and `toddwyder/julia-next` with
the code in `scripts/update-report.mjs`. It reads the ntfy topic from
`/home/ubuntu/.config/julia-runner/ntfy.json` and the Julia Runner app key from
`/home/ubuntu/.config/julia-runner`.

## Merging a mission control pull request

Merging is the whole step: `gh pr merge <number> --squash`. GitHub deletes the branch itself when
the pull request lands, because `delete_branch_on_merge` is on in this repository and in
`julia-next`; that is what keeps `check-branch-pr` green on main. Nothing on the server needs a
hand afterwards, and nobody pulls, builds or restarts anything by hand.

`card-machine-update.timer` runs `scripts/update-mission-control.ts` from the checkout every five
minutes, and 90 seconds after boot. The timer is installed once, by the commands below; after that
nothing on the server needs a hand. The update fetches `origin/main`, detaches
`/home/ubuntu/card-machine` onto it, installs each dependency tree whose lockfile it has not
already installed, builds `dashboard/`, restarts `card-machine-run-view.service`, and only then
records the commit it is serving in `.artifacts/mission-control-build.json` (`commit`, `previous`,
`updatedAt`, `checkout`). Squash merges are not descendants of the branch that landed them, so the
update detaches onto the ref rather than asking git to fast-forward.

Five facts about that update:

- It skips while a card is starting or running, reading liveness the way Start does: a record
  whose heartbeat is 30 seconds old or more belongs to a card that is no longer there, so a killed
  or rebooted card does not hold updates back for good. Rebuilding `dashboard/.next` under the
  running `next start` would serve mismatched chunks, so the next timer run does the work once the
  card ends.
- It skips when the checkout holds a change outside `graphify-out/`, naming the paths in the
  journal. The knowledge graph is generated in the checkout and is not tracked, so the move leaves
  it alone; anything else there is someone's work in progress. An untracked file
  sitting where main adds one stops the move the same way, and names that file.
- It installs dependencies with `npm ci --include=dev`. The unit runs with `NODE_ENV=production`
  for the build, and npm reads that as "omit dev" — but the dashboard cannot build without
  `typescript`, and a card run imports `@mastra/code-sdk`, both of which are dev dependencies.
  `.artifacts/mission-control-work.json` keeps the fingerprint of the lockfile each tree was
  installed from, so a tree already installed is skipped, including on a retry after a failed
  build. It reads the run record again before building and restarting, so a card that starts
  during the install still stops the update before the page is touched.
- A run that fails names its phase in `journalctl --user -u card-machine-update.service` (`read`,
  `fetch`, `move`, `install`, `build`, `restart`, `health`, `record`). `npm run build` writes into
  the same `dashboard/.next` the service serves, so a failed build leaves the Run view down; the
  updater writes that commit and phase into the work file and every later run skips that merge
  instead of rebuilding a broken page every five minutes. A merge that fixes main clears it, and
  the journal names the phase that failed until then. A health check that fails is the exception:
  the restart already put the new build on screen, so the record names it, the run reports the
  failed check and exits. Every later run has nothing to build, but each one still asks the page
  for an answer, so a Run view that stopped serving is named on every tick instead of once.
- It answers "which commit is the Run view serving" with
  `cat .artifacts/mission-control-build.json`. There is no `/api/health` route; the update reads
  `http://127.0.0.1:4314/control` once the service is back and calls the run failed unless it gets
  an answer below 400 within 30 seconds.

Both units are user units, installed beside the Run view's:

```sh
install -D -m 0644 scripts/server/card-machine-update.service ~/.config/systemd/user/card-machine-update.service
install -D -m 0644 scripts/server/card-machine-update.timer ~/.config/systemd/user/card-machine-update.timer
systemctl --user daemon-reload && systemctl --user enable --now card-machine-update.timer
```

`scripts/server-in-use.ts` names both, so the nightly cleanup never stops them.

Mission control is served from this checkout, `/home/ubuntu/card-machine`, and from nowhere else.

## Scratch and daily maintenance

Throwaway copies use `~/.local/state/julia-scratch` by default. Each card run's record stays
in `.artifacts/run-view` so a card can be read back after any number of days. The user tmpfiles
configuration `~/.config/user-tmpfiles.d/julia-scratch.conf` only creates the folder; it never removes
anything inside it, because tmpfiles decides by a folder's own time, which does not change when a file
inside is edited. The repository holds that file as `scripts/server/julia-scratch-tmpfiles.conf`, and
installing it is the one step needed on a new server:

```sh
install -D -m 0644 scripts/server/julia-scratch-tmpfiles.conf ~/.config/user-tmpfiles.d/julia-scratch.conf
```

The disk check owns every deletion in the scratch folder. It treats a folder as in use when anything
inside changed within the last day or a running process has its working directory or an open file
inside it (`scripts/in-use.ts`); the same rule decides the daily leftovers cleanup and the weekly
`card-*` worktree sweep (`scripts/stale-worktrees.ts`). Every deletion it makes, including the `/tmp`
sweep and each cache or Docker reclaim step, is written to
`~/.local/state/julia-disk-check/deletions.log` (time, path, size, last change, owner) and to that
run's journal; the file keeps the last 2000 lines. The disk check also sweeps `/tmp`, removing entries
untouched for 24 hours except `/tmp/mc` and `systemd-private-*` folders, which belong to Mastra Code and
to a live service respectively. A card's own run removes its worktree when it ends with no changes and
keeps it when it has changes for a person to read; the disk check removes the kept `card-*` worktrees
nothing has touched for a week, and only while no card is running. The stock
`systemd-tmpfiles-clean.timer` runs daily.
User lingering is enabled, so user timers continue without a login. Inspect them with
`systemctl --user list-timers --all` and inspect cleanup with
`journalctl --user -u systemd-tmpfiles-clean.service`. `julia-disk-check.timer` runs daily (unit file in `~/.config/systemd/user`).
The disk check alerts Todd on JUL-276 only when the machine fails to recover alone (below 10 GB free disk, below 1024 MB available memory, or leftovers remain after cleanup) through the Julia controller account.
Inspect its result with `journalctl --user -u julia-disk-check.service`.

The check answers that question from Start's session record, and nothing else. A record that cannot be read cannot say which card is running, so the check deletes nothing at all: every item is kept with the reason `Session record unreadable`, and the run reports FAIL so the silence is visible. A machine with no record at all has never had a card started on it, and nothing is running.

Disk reclaim waits for a quiet machine too: it runs only when the session record is readable and no card is running, because a card's build is what fills the image list, the package caches and `/tmp`. It reports the wait as a problem and frees nothing rather than guess. The check reads the record twice on that path, once before the cleanup and once more before it frees anything, so a card that starts while the cleanup runs stops both. `npm run check:server -- --clean` and the cleanup a card start performs each ask once only; they delete the same rows the check prints, and neither touches reclaim.

The checkouts and services the machine is built from are kept. Files a live process holds open are kept too. A fixed list would go stale, so `scripts/server-in-use.ts` asks: a user or system unit is in use when it is named in `IN_USE_SPEC`, a process is in use when it belongs to one of those units, to a terminal a person is using, or to a running card, and a folder is in use when a named current use points at it. While any card is running, no unit is stopped, whatever its state, because the card may have installed it and not started it yet. An enabled unit, or one an enabled timer wakes, whose `ExecStart` or `WorkingDirectory` points into the old setup is a leftover, unless its name is in `IN_USE_SPEC` — the unit that owns that address has to move it, not the nightly cleanup. One limit is known: the unit scan keeps one file per unit name, so when a user and a system unit share a name only the first folder walked is read. No such pair exists on this server; if one appears, split the names. The old workflow's run state under `.artifacts/flow` is kept only while a card runs, because a card's files may sit under it; once no card runs, it is a leftover like any other.

### The Run view service

`card-machine-run-view.service` serves the Run view Todd opens at `https://ovh.tail91f394.ts.net/control`, from `dashboard/` on port 4314. It is a user unit, enabled, and restarts itself every five seconds if it stops. `scripts/server/card-machine-run-view.service` holds the copy to install, and `tailscale serve` maps the path to `http://127.0.0.1:4314/control` (the address needs the `/control` suffix, because the app serves its own base path).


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

Mastra Code's store prunes rows when a session opens (14 days, at most 50 000 rows a table), and DuckDB keeps the pages those rows used, so the file only grows: on 26 November it held 13.2 GB after eleven days, about 1.2 GB a day, and it was the measurement behind JUL-417's disk growth. Two facts follow. `scripts/disk-reclaim.ts` deletes the store only when no process holds it open and it is over `MASTRACODE_TRACE_MAX_MB`, because deleting a file a session holds frees nothing until that session exits. And `observability.localTracing` in `~/.local/share/mastracode/settings.json` switches the store off entirely; it is `false` on this server, so a session started from now on records no local traces.

Reading a trace file by hand needs a DuckDB client. `@mastra/duckdb` is a dev dependency of this
repository, so the repo root has one:

```sh
node -e "const {DuckDBInstance}=require('@duckdb/node-api');..."
```

Four facts that cost failed runs on 30 October: `connection.runAndReadAll(sql).getRowsJS()` returns rows as arrays, not objects (`getRowObjectsJson` does not exist on the reader); values come back as `BigInt`, so `Number()` them before arithmetic; `duckdb_tables().estimated_size` is a row count, not bytes, so measure payloads with `sum(length(cast(column as varchar)))`; and `octet_length` is not implemented for `VARCHAR` here, so cast first. A connection holds a file's lock until it is closed, so close the connection and then the instance.

## GitHub boundaries

Use ordinary signed-in GitHub access for authorized cards. Keep authentication material inside its trusted process. Evidence and notes belong on the card branch and pull request.

## The runner's own GitHub identity

The runner is a GitHub App named **Julia Runner**, slug `julia-runner`, id `5561742`, installed on `julia-next` only. Its credentials came from GitHub's manifest flow on 1 November 2026 and sit in `/home/ubuntu/.config/julia-runner` at 0600 in a 0700 directory.

- `app.json` holds the app id, client id and client secret.
- `private-key.pem` holds the App's private key.
- `installation.json` holds installation `177375308`.
- `setup-status.json` holds the four steps of the setup run.

GitHub granted it checks write, statuses write, pull requests write, contents write and metadata read. Anything it opens is authored `julia-runner[bot]`: pull request 399 was the first, on `runner/identity-proof`.

To act as the runner, sign an RS256 JWT with `private-key.pem` (issuer is the app id, expiry within ten minutes), trade it for an installation token at `POST /app/installations/177375308/access_tokens`, and call the API with that token. A personal token cannot do this: `POST /check-runs` answers 403 for one.

The page that created the App was a one-off script, never a service. It ran on 1 November 2026, wrote these four files and stopped; nothing on the server starts it, and its code lived only in the closed pull request 398.

## Update notifications

`scripts/update-report.mjs` posts Julia update alerts to the ntfy topic named in `/home/ubuntu/.config/julia-runner/ntfy.json`. On ntfy.sh the topic name works as a password: anyone who knows it can read the alerts and post to it. It stays in that file and is never written in the repository.

Join the topic on a new device by reading the name from that file on the server, then:

- Desktop Chrome: open `https://ntfy.sh/<topic>` and allow notifications when the browser prompts you.
- Android: install the ntfy app and subscribe to `<topic>` on `ntfy.sh`.

To verify delivery after subscribing, post a test message from the server:

```sh
curl -H "Title: Julia update test" -d "Test notification from Julia." "$(jq -r '.server + "/" + .topic' /home/ubuntu/.config/julia-runner/ntfy.json)"
```
