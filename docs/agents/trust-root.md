# The trust root: what root runs, and who approves it

The box reaches root one way: `card-machine-host deploy` runs the merged `main` as root. That is deliberate
— a merge reaches root on the next deploy instead of one deploy late — and it means a merged commit is a
commit root runs. So the files that decide what root does are the trust root.

`/machine/verdict.ts` and `/checks/` have needed the code owner's approval since the ruleset landed. The
server scripts did not, although `scripts/server/host.ts` is the payload the sudoers rule runs,
`scripts/server/provision-host.ts` writes homes and credentials, and `scripts/server/lockdown.ts` removes the
blanket sudo grant. A diff to any of them decided what root ran with nobody able to review it. That was the
gap.

## What the rule is

- Every file root runs is declared in `checks/trust-root.ts` (`ROOT_ENTRIES`) with the reason it runs as
  root, and every one of them is named in `CODEOWNERS`.
- Everything each declared entry point imports is named in `CODEOWNERS` too. An ungated helper reached from a
  gated entry point is the same power with a longer path.
- Nothing else may be a privileged entry point. A unit directive with a `+` or `!` prefix that names a repo
  file, and every `server:*` script in `package.json`, has to resolve to one of the declared entries.

Todd's account is the code owner. The advisor gives that approval on his behalf.

## Why this is enough

The objection to provisioning from the deploy was "privilege escalation by PR": a merge would reach root
without review. With this rule a merge cannot reach root through a new file at all — CI fails first — and a
change to an existing root file cannot merge without the code owner's approval, which is the same gate the
verdict and the checks answer to. That is what makes running root work out of a merged release legitimate
rather than a hole.

## What it does not cover

The rule is about which files can run as root, not about what they do once they are trusted. A change that
is approved can still be wrong. That is why a root-run step also has to be verifiable from outside: see
[server-provisioning.md](server-provisioning.md), which requires the step to print what it did and refuses
to claim success otherwise.
