# Provisioning the machine's users, keys and tools

PLAN 5. One script makes the box match what a card run assumes. It is idempotent, so running it
again after a change reports what already exists and writes only what does not. It never removes
the operator's sudo: that is one-way, so it is its own script.

```sh
sudo pnpm run server:provision
sudo pnpm run server:units
sudo pnpm run server:doctor
sudo pnpm run server:lockdown --apply   # last, once, deliberate
```

## Users

| User | What it is for |
| --- | --- |
| `card-machine` | Runs `card-machine-mastra.service`. The only user that reads the GitHub App keys and the Linear token. Starts and stops run units through one sudoers rule naming one wrapper. Runs no agent. |
| `card-root` | Runs the Root agent for one card run: it plans, splits work and reports. |
| `card-owner` | Runs an owner agent: it builds in its own worktree and pushes its own branch. |
| `card-verifier` | Runs a verifier agent: it reads a lane and reports, and writes no code. |
| `card-janitor` | Runs the cleanup session at the end of a run. May create and delete inside `/srv/card-runs` and `/srv/card-evidence` and nowhere else. |
| `card-seat` | Runs the text-only seat, one short-lived unit per turn. Holds the Antigravity sign-in, made once by the operator as this user and never copied, and works in a folder the unit manager makes for the turn and takes away when the unit ends. Its only tools are the text it is given; every file, terminal and permission request is refused by the seat's own code before the agent acts on it. |

The five agent users share group `card-agents`, which has traverse only (`--x`) on the two run
directories. A run's own directory is created by the machine and owned by the agent that works in
it, so one agent cannot list or read another run's files. The same traverse-only grant applies to
`/home/ubuntu`: every user above may pass through it to reach the checkout and the shared skills
folder, and none of them can list it. The operator's own storage that has held a key — `.commandcode`,
`.config/julia-agents`, `.local/share/mastracode` — is `0700`, so traverse buys an agent nothing
there. `card-janitor` also has `rwx` on the two
directories themselves, because removing a run's directory needs write on its parent; that also
lets it list the run names, and nothing inside a run it does not clean.

## sudoers

Two files, both written from the script and checked with `visudo -cf` before they are installed.

`/etc/sudoers.d/card-machine` lets `card-machine` run one program as root:

    card-machine-run start <root|owner|verifier|janitor|seat> <card-unit> [--home <dir>] -- <command...>
    card-machine-run run <root|owner|verifier|janitor|seat> <card-unit> --max-seconds <n> -- <command...>
    card-machine-run stop <card-unit>
    card-machine-run list <card-pattern>

`/etc/sudoers.d/card-machine-host` lets `ubuntu` run one program as root, and only with fixed
arguments:

    card-machine-host deploy
    card-machine-host verify
    card-machine-host restart card-machine-mastra.service
    card-machine-host restart card-machine-run-view.service
    card-machine-host status card-machine-mastra.service
    card-machine-host status card-machine-run-view.service

Nothing else without a password. The one other grant is break-glass, `(ALL:ALL) ALL` behind Todd's
password asked every time, which no agent can use; [break-glass.md](break-glass.md) says why it is
there. In particular `ubuntu` cannot install a unit file, cannot `systemctl stop` anything, and
cannot pick a unit name: both names are literals in the rule, and the tool refuses anything outside
its own list before it reaches systemctl. That is what a deploy is allowed to be.

Then `/etc/sudoers.d/90-cloud-init-users` — cloud-init's `ubuntu ALL=(ALL) NOPASSWD: ALL` — is
removed by `pnpm run server:lockdown --apply`, the last step of provisioning. Until it went, anyone
who could run a command as `ubuntu` could stop any unit, write over a live service's unit file or
take a port a stopped service had freed, whether that was a proof, a scene harness, a builder or a
workflow step. The incidents of 2, 5 and 6 Dec were all that one grant. Lockdown refuses to run
until `card-machine-host status` answers for both live units, because a box with no blanket grant
and a broken tool has no way to deploy and no way to fix itself from a login.

`/usr/local/lib/card-machine/host.ts` — the file behind that shim — follows main. After both units
are answering from the release a deploy just published, the tool installs the copy from that same
commit beside itself, asks it one question (`status card-machine-mastra.service`), and only then moves
it into place in one step. A copy that cannot answer is removed and the working one stays, so a bad
tool cannot leave the box with no deploy at all. This is there because the alternative was measured:
the release prune was merged, deployed and never ran, because the installed tool predated it, and
after the lockdown nothing on the box could replace it. `card-machine-host verify` reports both halves
— the units and the tool — so a box running a tool main does not have says so instead of quietly
ignoring the merges that assume it does.

Provisioning is still how a tool reaches a box that has none: the first copy is written by root, once.
Every merge after that is enough.

`/usr/local/sbin/card-machine-run` is the same file in every checkout, generated by the script. It
checks that the role is one of the five, that the unit name is `card-` and lower-case letters, digits
and dashes (6 to 60 characters), and that nothing but a command follows a literal `--`. Then it runs
`systemd-run --uid=card-<role> --unit=<unit>`, or `systemctl stop -- <unit>`, or
`systemctl list-units` for units beginning `card-`. `start` is for long-lived units and returns at
once; `run` is one turn run to completion, with the caller's stdin reaching the unit and its stdout
coming back (`--wait --pipe`, capped by `RuntimeMaxSec`), which is how the text-only seat gets its
question in and its answer out without a poll loop. `run` also gives the turn its own folder: a
systemd `RuntimeDirectory` named after the unit, owned by `card-<role>` and handed to the turn as
`TMPDIR`, which systemd removes when the unit ends. The seat works inside it and never deletes, so no
machine code deletes anything at all — the unit manager does. No agent user has sudo.

A `run` turn is also fenced by systemd, not by the code inside it: `MemoryMax=2G`, `NoNewPrivileges=yes`
so nothing can gain a privilege it did not start with, and `/home/ubuntu` mounted read-only, so even a
turn that found a way to a filesystem call could not write into the operator's home. The turn's own
home stays writable, because the seat's sign-in lives there and refreshes. `PrivateTmp` is deliberately
not set: the route check leaves a canary in `/tmp` for the isolation probe and a private `/tmp` would
hide it, so the probe would prove nothing.

The wrapper exists because sudo matches a wildcard against the whole argument string, not one
argument: `systemctl stop card-*` also allowed `systemctl stop card-x sshd.service`, which was proven
on this box on 4 Dec and would have let the machine stop any unit by name. `evidence/server-setup/live-proof.sh`
proves the wrapper allows a role unit, refuses an unknown role, refuses a unit name that is not a
card run unit, refuses arguments smuggled before the `--`, and that a bare `sudo -n systemctl stop`
and the old two-name form are both refused as needing a password.

## Keys

The two GitHub App private keys are read out of `/home/ubuntu/.config/julia-agents/keys.json`
as `ubuntu`, encrypted with the host key into `/etc/credstore.encrypted/`, and never written to
disk in plaintext. `card-machine-mastra.service` loads them with `LoadCredentialEncrypted=`, so the
only plaintext copy is `/run/credentials/card-machine-mastra.service/`, readable by
`card-machine` alone and gone when the unit stops.

- `card-machine.github-app-key` — the `todd-card-machine` App, used to push and merge.
- `card-machine.github-verifier-key` — the `todd-card-verifier` App, used to post the verdict check.
- `card-machine.command-code-key` — the Command Code plan key (`COMMANDCODE_API_KEY` in `keys.json`).
  The proxy reads it and hands each run unit a token, so no agent and no generated `settings.json`
  ever holds it; `checks/no-secrets.ts` fails a checkout that carries one.
- `card-machine.executor-{machine,verifier,build}.op-sa-token` — the three Executor vault tokens. These are not
  written here: they arrive through the sealing page and the handoff (`docs/agents/secret-zero.md`), and each
  Executor unit loads its own with `LoadCredentialEncrypted=`.
- `card-machine.hand-token` — a token the operator's own sessions present to the proxy. The script
  writes it once to `/home/ubuntu/.config/julia-agents/hand-token` (mode 600) and rewrites the
  `CommandCode` entry in `~/.local/share/mastracode/settings.json` to
  `http://127.0.0.1:4477/v1` with this token, keeping one `settings.json.before-proxy` backup. So the
  operator's settings file holds a token, not the key, and a `grep` for the key there finds nothing.
- `card-machine.linear-token` — a Linear bearer token, minted by the script from the app in
  `keys.json` (`LINEAR_CLIENT_ID` and `LINEAR_CLIENT_SECRET`) with the OAuth `client_credentials`
  grant and the scopes `read write issues:create comments:create`. Nobody types it in, and the
  plaintext never touches the disk: it goes straight into the encrypted credential. Linear grants it
  for 30 days, and running `pnpm run server:provision` again mints a fresh one, so provisioning is
  the renewal.

Each file is named `card-machine.<name>.cred` and encrypted with `--name=<name>`, because systemd
refuses a credential whose embedded name does not match the one the unit asks for. Decrypting needs
root: `sudo systemd-creds decrypt --name=linear-token /etc/credstore.encrypted/card-machine.linear-token.cred -`.

## Model access

Agents reach Command Code models through `machine/mastra-server.ts`, an OpenAI-compatible pass-through
on `127.0.0.1:4477` that adds the plan key upstream. Each run unit gets a token minted by
`machine/unit-runner.ts` and written into that unit's own generated `settings.json`; a request with no
token, an expired token or a revoked one is refused before anything leaves the box, so an agent can
call a model but cannot read the key that pays for it. The key remains in two places no agent can
read: the operator's own `0600` files and the unit's own credential mount, which only `card-machine`
may read. `evidence/server-setup/proxy-proof.sh` greps the whole box as each agent user and finds
nothing, and proves that a model call with the operator's token comes back naming the configured
line.

## Tools

`bun` is installed at `/usr/local/bin/bun` from the operator's own copy, so a card's shell finds
the same runtime CI uses. `sqlite3` comes from the distribution. `gitcrawl` v0.20.0 is installed
from its release archive, and the archive's sha256 is pinned in the script: the GitHub signal
provider runs `gitcrawl sync` and reads the SQLite database it writes. The Antigravity CLI is
installed at `/usr/local/bin/agy`, world-executable, because `card-seat` cannot reach a binary
under the operator's home. The seat signs in to it once, as `card-seat`, with
`sudo -u card-seat /usr/local/bin/agy acp --login`; that sign-in lives in `/home/card-seat` and is
never copied.

## No logins on the box

Nothing here signs in to GitHub, and `checks/no-human-login.ts` fails if any home on the box holds
a `gh` login, stored git credentials, `.netrc`, a GitHub token in a shell, session or git file, a
`GH_TOKEN`/`GITHUB_TOKEN` handed to every command, or a git credential helper that would write the
password down. It needs root to read `/root` and every other home, and this box has no password to
`sudo` with once lockdown has run, so it is run from the provider console as root: a home it could
not open fails the check rather than being skipped. It prints file names and token prefixes only,
never a token. The provisioning script runs it as its last step, and `pnpm run server:doctor` runs it
again alongside `checks/host-skills.ts`. Todd's login is off the server and stays off.

The script also removes the duplicate skill copies that used to shadow the shared folder — one
skill name may appear once on the box, and `checks/host-skills.ts` is what keeps it that way.
