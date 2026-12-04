# GitHub App identity boundaries

`machine/github-app-identity.ts` retains credential extraction, environment scrubbing, sandbox GitHub configuration, and installation-token support for later rebuild PRs. The old verifier tool wiring is removed; this build does not post a verdict.

## Proof

Run `node --test machine/github-app-identity.test.ts`. Capture the checks proving both private keys and ambient credentials are scrubbed, the sandbox GitHub config is isolated, and the machine token requests `checks: read`, not write. Never print real keys or tokens. A fixture test proves the environment contract, not successful live token minting.

Do not restore the removed credential wrapper or use Todd's personal GitHub login. Server provisioning and verdict posting are separate later rebuild steps.
