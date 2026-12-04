# Pull-request lookup

`machine/pull-request-lookup.ts` uses `@linear/sdk` to read open GitHub PR attachments on a card. A single attached open PR wins. Multiple open attachments refuse rather than choosing one. An incomplete attachment list refuses. Only an empty successful Linear lookup permits a fallback to the checked-out GitHub branch through `gh`.

## Proof

Run `node --test machine/pull-request-lookup.test.ts`. Keep results for attachment preference, duplicate URLs, ambiguity, incomplete pagination, Linear errors, exact branch/worktree fallback, and GitHub failures. Negative tests use fixtures and must not mutate real cards.

A live lookup, if authorized, is read-only. Record the card identifier, returned PR URL, and queried branch without credentials. Do not invoke the removed stage loop or start a card to test lookup. This module is retained for the replacement workflow, not connected to the stopped Start handler.
