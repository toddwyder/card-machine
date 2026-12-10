# AGENTS.md — card-machine

Read /home/ubuntu/home/AGENTS.md first; it holds the shared rules. This file holds what is specific to card-machine, the machine that runs cards for every project.

## Work
- Cards are stopped for the rebuild. Start stays in mission control but says so and starts nothing until PR 9 wires it to the `cardRun` workflow; no script starts a card.
- A specific model lives only in the pstack models file, `~/.agents/pstack-models.md`. The machine's models reader is the only code that names its lines; no guard in this repository enforces a criterion's wording.
- `check-branch-pr` fails any branch that is pushed without a pull request. Run `pnpm run check:before-push` before a branch's first push. It runs every CI check this machine can run without a network account, in CI's order.
- Card runs read shared skills, pstack included, from `/home/ubuntu/home`; this repo keeps only its own skill, `verify-card-machine`, in `.agents/skills/`, read from the checkout. Edit a skill in the folder it lives in.

## Graphify
This repository has two knowledge graphs built with [Graphify](https://docs.graphify.com).
- Julia code, Julia docs and this repo's own skills are in the repository graph, `graph.json` in `graphify-out/`, which is generated in each checkout and never committed. Ask it with `graphify query "<question>"` before grepping or reading files. When the file is missing — a fresh clone, or a card's worktree — build it with `graphify update .` (code only, no model calls, seconds).
- The Mastra documentation installed here is in `graphify-out/mastra/graph.json`, committed because rebuilding it costs a semantic pass over every installed package's docs. Ask it with `graphify query "<question>" --graph graphify-out/mastra/graph.json`.
- For one symbol, use `graphify explain "<symbol>"`. For what depends on it, use `graphify affected "<symbol>"`.
- Code rebuilds after each commit through the installed git hooks. Markdown changes and Mastra upgrades need the commands in [docs/agents/graphify.md](docs/agents/graphify.md).

## Server
- Mission control is served by `card-machine-run-view.service` on port 4314, as user `card-view`, from a root-owned release in `/srv/card-machine/releases/<sha>`. A merge to main deploys it through `.github/workflows/deploy-mission-control.yml`, which does nothing but `sudo -n card-machine-host deploy`. That one tool fetches origin/main, exports and builds the tree as the service user, locks it to root, swaps `current` and restarts both units; there is no update timer, nobody pulls or builds by hand, and nothing running as ubuntu can change what a live service serves. The file behind the sudoers shim is a fixed loader: it runs the copy of the deploy tool inside the release `current` names, so a merge changes what root does on the next deploy instead of one deploy late. If that payload will not start, the loader runs the previous release's copy, which is how the box repairs itself with nobody at a console; the unit's single privileged line reinstalls the loader from the release if it is ever missing.
- Every unit this machine runs is checked in under `scripts/server/units/`, with `Restart=always`, `RestartSec=5`, `StartLimitIntervalSec=60`, `StartLimitBurst=5` and a `MemoryMax`: a killed service is back within five seconds, and a service that fails on every start is stopped after five starts in a minute instead of cycling for ever. `checks/units.ts` fails a unit that drops one of those, and the units are installed from a release by `card-machine-host deploy`, never from a checkout.
- The box has no swap: `card-machine-host deploy` runs `swapoff -a` and comments the swap line in `/etc/fstab` (the original is kept beside it as `/etc/fstab.before-no-swap`) before it builds anything, and refuses when memory cannot take the swapped pages back. `verify` fails a box that has swap. The pages already in `/swapfile` stay there until a person overwrites or removes it.
- Nothing on the server sweeps, kills a process, stops a unit or deletes anything outside a run's own `card-<run-id>-*` units and directory. `checks/no-sweeps.ts` fails machine code or a workflow step that tries.
- Each part of the machine runs as its own Unix user (`card-machine`, `card-root`, `card-owner`, `card-verifier`, `card-janitor`, `card-seat`, and `card-view` for mission control); `pnpm run server:provision` creates them, the sudoers rules, the release tree, `/srv/card-runs`, `/srv/card-evidence`, the encrypted App keys and the tools, and `pnpm run server:doctor` checks the box again. `pnpm run server:lockdown --apply` is the last step and removes the operator's blanket sudo; until it runs, any command run as `ubuntu` can stop or replace a live service. [docs/agents/server-provisioning.md](docs/agents/server-provisioning.md) says what each user may do.
- Credentials live in the owning service's systemd credentials, never in a shared wrapper or another user's environment.
- The Executors run one per account — `card-executor-machine` (port 4788, vault Julia Agents, and the GitHub minter), `card-executor-verifier` (4789, Julia Verifier, the only account with a tool that can post a verdict) and `card-executor-build` (4790, Julia Build, Command Code/Sentry/Axiom/Linear only) — because Executor mints one bearer per instance and has no per-caller identity, so "who may read this vault" is file ownership, not policy. `card-machine-host deploy` creates them and installs their units from the release after the live units answer; an instance with no token yet is left stopped and named in the deploy report instead of failing it. [docs/agents/executors.md](docs/agents/executors.md) says what each one is for.
- A card's only route to the network is one process: `card-machine-iron-proxy.service` runs iron-proxy on loopback with a default-deny allowlist from `scripts/server/iron-proxy.yaml`, and it is the one thing that holds a real service key — a card's agents carry placeholders, and a request to a host nobody approved is refused. It ships shut, with no host approved and no secret reference written, and the deploy report says whether it is up. [docs/agents/iron-proxy.md](docs/agents/iron-proxy.md) says what it is and what it does not do.
- The one key that cannot live in 1Password is the token that reads 1Password. It arrives as a sealed envelope: root makes a keypair on the box and prints the public half in the deploy, a person seals the token to it in their browser at `/control/seal` or on their own machine, and the next deploy opens it into an encrypted systemd credential that the one service needing it decrypts for itself. Nobody types a secret into a terminal and no agent ever holds one. [docs/agents/secret-zero.md](docs/agents/secret-zero.md) says how.

## Finish
A card's own cleanup session removes that run's checkouts and files; it is the only code path allowed to delete.

## Enforced rules

| Rule | Enforcement |
| --- | --- |
| Skill names are unique across this repo's skills. | `node scripts/check-skill-names.mjs` rejects duplicate frontmatter names. |
| Current agent-read files point only at paths that exist. | `node scripts/check-agent-links.ts` checks the entry points and this repo's skills. |
| Agent-facing docs name kinds of model only (free or paid), never specific models. | `node scripts/check-doc-models.mjs` runs in the `repository-hygiene` CI job. `scripts/check-doc-models.test.mjs` plants a specific model name in an agent-facing doc and fails if the check stops catching it. |
| No `pull_request` or `pull_request_target` workflow names a self-hosted runner. | `node checks/no-self-hosted-pr.ts` runs in the `repository-hygiene` CI job and in `pnpm run check:before-push`. `checks/no-self-hosted-pr.test.ts` plants a pull-request workflow on the self-hosted runner and fails if the check stops catching it. |
| Machine code and workflow steps kill no process, stop no unit and delete nothing outside a run's own `card-<run-id>-*` units and directory. | `node checks/no-sweeps.ts` runs in the `web` CI job, which has the compiler it reads structure with, and in `pnpm run check:before-push`. `checks/no-sweeps.test.ts` plants a kill, a unit stop and a deletion, and fails if the check stops catching them. |
| Every dependency owner installs with pnpm: one `pnpm-lock.yaml` beside its `package.json`, no npm or Yarn lockfile anywhere. | `node checks/lockfiles.ts` runs in the `repository-hygiene` CI job and in `pnpm run check:before-push`; `checks/lockfiles.test.ts` plants a `package-lock.json`, a `yarn.lock` and an owner without a lockfile, and fails if the check stops catching them. |
| Every server unit this machine runs restarts itself, never gives up, carries a memory cap, and lets neither a core file nor swap hold its memory (`LimitCORE=1`, `MemorySwapMax=0`). | `node checks/units.ts` runs in the `repository-hygiene` CI job and in `pnpm run check:before-push`; `checks/units.test.ts` plants a unit that gives up, one that waits ten seconds, one with no cap, one that can dump core or swap and a deleted unit, and fails if the check stops catching them. |
| Every code file a pull request adds or changes is TypeScript. | `pnpm run check:language` runs in the `web` CI job and in `pnpm run check:before-push`. |
| The JSX the root type check compiles has React's types in the root install. | `node scripts/check-root-jsx-types.ts` runs in the `repository-hygiene` CI job and in `pnpm run check:before-push`; `scripts/check-root-jsx-types.test.ts` plants a JSX file in the root program without the types and fails if the check stops catching it. |
| A pull request's reviews must name its current head commit. | `node checks/review-names-head.ts` runs in the `review-names-head` workflow (`.github/workflows/review-names-head.yml`), a required check, and judges the base branch's copy; `checks/review-names-head.test.ts` plants a stale, a missing and a dismissed review and fails if the check stops catching them. |
| Every branch except `main` has an open pull request to `main`. | `node scripts/check-branch-pr.mjs` audits GitHub branches and open pull requests in CI. |
| Every code file is reached from a live entry point: Start, mission control, a server service or timer, or CI; nothing imports a module the old machine owned. | `pnpm run guard:reach` runs dependency-cruiser over the whole repository and names any file no live entry point reaches, and fails any import of a deleted stage-loop, sweep, update-report, brief, Linear CLI, key-wrapper, deploy or guard module. `machine/guards/guard.test.ts` plants an unreached file and fails if the rule stops catching it. |
| Every workflow `uses:` reference is pinned to a full commit SHA, no workflow sets a literal `node-version`. | `scripts/renovate-config.test.ts` runs with the local package tests and plants one violation per rule to prove each check catches it. |

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
