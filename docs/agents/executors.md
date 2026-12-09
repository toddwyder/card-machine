# The Executors: one per account, because a key belongs to an account

Three Executor instances run on this box, one for each Unix account that needs to read a 1Password vault. They
are installed and enabled by `card-machine-host deploy` from `scripts/server/executors.ts`, out of the release
`current` names, exactly like the two live units.

## Why three and not one

Executor mints one bearer token per instance and has no per-caller identity. "The machine may read vault Julia
Agents and the builder may not" therefore cannot be a policy inside one instance — everything that can reach the
instance can use everything it holds. So the boundary has to be file ownership: the verifier's 1Password token
exists in a directory only the verifier's account can read, and the tool that posts a verdict exists only in
that account. One instance with three connections would put every key behind one bearer.

| instance | account | port | vault | what it is for |
| --- | --- | --- | --- | --- |
| `machine` | `card-executor-machine` | 4788 | Julia Agents | the agents reach the card machine through this one, and it also runs the GitHub minter |
| `verifier` | `card-executor-verifier` | 4789 | Julia Verifier | the checker posts the verdict, and no other account has a tool that can |
| `build` | `card-executor-build` | 4790 | Julia Build | the builder gets Command Code, Sentry, Axiom and Linear, and nothing else |

The accounts have no home and no login shell. Their state is `/var/lib/card-executor/<instance>`, 0700 and owned
by the account, because `ProtectSystem=strict` makes everything else read-only to them. Their token is
`/etc/credstore.encrypted/card-machine.executor-<instance>.op-sa-token.cred`: ciphertext under the host key,
0600 root, sealed there by the handoff in `scripts/server/secret-zero.ts`. The unit loads it with
`LoadCredentialEncrypted=`, so the token is never a plaintext file, never in the unit file, never in argv, and
never in what `systemctl show` prints; systemd decrypts it into `/run/credentials/<unit>/op-sa-token` for that
process alone.

## The GitHub minter

Executor cannot sign RS256 — there is no GitHub plugin and no crypto primitive in its sandbox — so an App key
cannot become an installation token from inside it at all. `scripts/server/github-minter.ts` is the door. It is
iron-proxy's internal token source. It listens on loopback only and answers one request, `POST /token` with an
`application/x-www-form-urlencoded` body of `grant_type=client_credentials`, `client_id` (the machine App id),
`client_secret` (the App's PEM, base64) and `scope` (`machine-api` or `machine-git`).

The App, the owner and the repositories (`machine/repos.json`) are fixed in the file, so a caller cannot pick an
installation, the verifier App or a wider grant. An unknown, duplicate or invalid field, a wrong method, path or
content type, or a body over 16 KiB is refused before any call leaves the box. GitHub's replies are never
forwarded: every upstream failure is one fixed `502 upstream_failure`, and GitHub calls never follow a redirect.
The `machine-git` token is `base64("x-access-token:<token>")` and carries only the contents grant. `expires_in` is
how long iron-proxy may cache the answer (ten minutes at most, never past the token's own expiry), not when GitHub
expires the token.

It signs one JWT, returns one installation token and holds nothing. It runs as `card-executor-machine` from the
release, with no `ReadWritePaths` because it writes nothing.

This is the one place the runbook's "everything through the Executor" shape needed a second process. It is not a
second way to be root: the unit is installed by the same deploy, from the same release, and its file is in the
code owner's list.

## What the deploy does, and the order it does it in

`provisionExecutors()` runs at the end of `deploy()`, after the two live units have answered and the release has
passed its checks. Started earlier it would point an instance at a release the deploy is about to roll back.
It creates the accounts and directories, installs the four units from the release, reloads systemd, and then, per
instance:

- binary, account and a 0400 token all present → enable and restart it;
- anything missing → stop and disable it, and say what is missing.

The binary is not where `npm install --global` would put it, for two reasons the deploy works around. npm reads
the caller's `~/.npmrc`, and the deploy runs with `HOME=/home/ubuntu`, where that file sets
`prefix=/home/ubuntu/.local`: a plain global install would land in a person's home and the units, which run as
`card-executor-<name>`, would find nothing to execute. So the install is `--prefix /usr/local`. And the platform
package ships the binary as `bin/executor` while declaring no `bin` field in its `package.json`, so npm links
nothing into `<prefix>/bin`; the deploy makes that link itself, from
`/usr/local/lib/node_modules/executor/bin/executor` to `/usr/local/bin/executor`, and asks the binary what
version it is afterwards.

Nothing in the deploy depends on the result. Mission control does not read any vault, so a box with no service
account token is still a box that serves cards; taking it down over a service that is not serving yet would be
the wrong trade. Every outcome is in `DeployResult.executors` (`ready`, and `waiting` with what each instance
lacks), which is what the deploy log shows.

## Deviations from the runbook, on purpose

`docs/agents/server-runbook.md` describes provisioning as a sequence a person runs (`pnpm run server:provision`,
then `server:units`, then `server:doctor`, then `server:lockdown`). The Executors are not in that sequence:
they are created by the deploy, because the deploy is the only thing that reaches root with nobody at a console,
and the runbook's sequence needs somebody at one. The same reason makes it legitimate rather than a hole — every
file that decides what root does is in `checks/trust-root.ts` and needs the code owner's approval to change.
See [trust-root.md](trust-root.md).

Two things the runbook expects that this does not yet do:

- **Seeding the instances.** `policies.create` to allow `executor.onepassword.*`, `onepassword.configure`, and
  the `coreTools.connections.create` entries are a charter, not a unit, and they need a service account that has
  a vault — which is the thing being waited for. They are a documented follow-up rather than deploy code.
- **The consumer switch.** `machine/github-app-identity.ts` still reads the App key from its own credentials and
  `publish_verdict` still signs with the verifier key in the builder's process. Moving both onto the minter and
  the verifier instance is the next change, and it must not land before a sealed token exists for the instance it
  moves to.

## Checking it without a deploy

`node scripts/server/executors.ts --check` reads and prints the same readiness the deploy reports, and needs no
privileges. Any other argument exits 77 when it is not root: installing is the deploy's job, and there is no
second verb for it.
