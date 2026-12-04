# Provisioning the machine's users, keys and tools

PLAN 5. One script makes the box match what a card run assumes. It is idempotent, so running it
again after a change reports what already exists and writes only what does not.

```sh
pnpm run server:provision
pnpm run server:doctor
```

## Users

| User | What it is for |
| --- | --- |
| `card-machine` | Runs `card-machine-mastra.service`. The only user that reads the GitHub App keys and the Linear token. Starts and stops run units through one sudoers rule. Runs no agent. |
| `card-root` | Runs the Root agent for one card run: it plans, splits work and reports. |
| `card-owner` | Runs an owner agent: it builds in its own worktree and pushes its own branch. |
| `card-verifier` | Runs a verifier agent: it reads a lane and reports, and writes no code. |
| `card-janitor` | Runs the cleanup session at the end of a run. May create and delete inside `/srv/card-runs` and `/srv/card-evidence` and nowhere else. |

The four agent users share group `card-agents`, which has traverse only (`--x`) on the two run
directories. A run's own directory is created by the machine and owned by the agent that works in
it, so one agent cannot list or read another run's files. The same traverse-only grant applies to
`/home/ubuntu`: every user above may pass through it to reach the checkout and the shared skills
folder, and none of them can list it. The operator's own storage that has held a key — `.commandcode`,
`.config/julia-agents`, `.local/share/mastracode` — is `0700`, so traverse buys an agent nothing
there. `card-janitor` also has `rwx` on the two
directories themselves, because removing a run's directory needs write on its parent; that also
lets it list the run names, and nothing inside a run it does not clean.

## sudoers

One file, `/etc/sudoers.d/card-machine`, written from the script and checked with `visudo -cf`
before it is installed. It lets `card-machine` run

- `systemd-run --uid=card-root|card-owner|card-verifier|card-janitor --unit=card-* ...`, and
- `systemctl stop card-*`,

and nothing else as anyone. No agent user has sudo. The `card-*` pattern also matches the machine's
own two units; `card-machine` runs them, so it could already stop itself, and no permission over an
agent user follows from it.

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
- `card-machine.hand-token` — a token the operator's own sessions present to the proxy. The script
  writes it once to `/home/ubuntu/.config/julia-agents/hand-token` (mode 600) and rewrites the
  `CommandCode` entry in `~/.local/share/mastracode/settings.json` to
  `http://127.0.0.1:4477/v1` with this token, keeping one `settings.json.before-proxy` backup. So the
  operator's settings file holds a token, not the key, and a `grep` for the key there finds nothing.
- `card-machine.linear-token` — a Linear API key. It cannot be derived from anything else, so
  the operator writes it once to `/home/ubuntu/.config/julia-agents/linear-api-key` (mode 600) and
  reruns the script. Without it the machine cannot move a card, so the script says so loudly
  instead of quietly leaving the credential out. That key is the one thing on this box only Todd
  can mint: the two App keys are in `keys.json`, a Linear API key is not.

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
provider runs `gitcrawl sync` and reads the SQLite database it writes.

## No logins on the box

Nothing here signs in to GitHub, and `checks/no-human-login.ts` fails if any home on the box holds
a `gh` login, stored git credentials, `.netrc`, or a GitHub token in a shell or git file. The
provisioning script runs that check as its last step, and `pnpm run server:doctor` runs it again
alongside `checks/host-skills.ts`. Todd's login is off the server and stays off.

The script also removes the duplicate skill copies that used to shadow the shared folder — one
skill name may appear once on the box, and `checks/host-skills.ts` is what keeps it that way.
