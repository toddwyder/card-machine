# Cleanup boundary

The whole-server room check and cleanup sweep are removed. Nothing in the machine may kill unrelated processes, stop unrelated units, or remove files outside its own run. `checks/no-sweeps.ts` enforces that boundary; the replacement per-run cleanup session arrives in a later rebuild PR.

## Proof

Run `node --test checks/no-sweeps.test.ts` and `node checks/no-sweeps.ts`. Capture the clean result and planted refusals for unsafe paths, mixed safe/unsafe arguments, dynamic unit names, and traversal. Inspect process and service state read-only to confirm no deleted-code process remains.

Do not fill the live disk, start a real card, or run a sweep as a test. Do not remove `/tmp/mc`, active checkouts, or other sessions' files. The scratch tmpfiles configuration must not restore a whole-server deletion path.
