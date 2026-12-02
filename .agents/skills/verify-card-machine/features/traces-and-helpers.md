# Trace pruning & helper records

## Sub-features

- Every `subagent_start` / `subagent_end` event during a stage is appended to `<session dir>/helpers.jsonl` and mirrored in `run.json` (`helpers[]`) with `toolCallId`, `agentType`, `kickoff`, `modelId`, timestamps, duration, and error flag
- `pruneRunTraces(dir)` runs in `machine/card-run.ts`'s `finally` block after every run to cap `observability.duckdb` within `TRACE_MAX_BYTES`
- Per-call model attribution is readable from `<session dir>/observability.duckdb` via `.agents/skills/verify-card-machine/scripts/call-models.ts`

## How to get to it (user POV)

Inspect `<session dir>/helpers.jsonl`, `<session dir>/run.json`, and `<session dir>/observability.duckdb` after a card run finishes or stops.

## Driving it with e2e

Headless machine feature (no browser screen). Exercise it on the server:

1. Drive `executeCardRun` with `subagent_start` and `subagent_end` events for both `poteto-agent` and `shipping-verifier` in a temporary session directory, then read `<session dir>/helpers.jsonl` and `<session dir>/run.json` directly from disk.
2. Create an oversized `observability.duckdb` trace file in a temporary session directory, run `pruneRunTraces(dir)`, and inspect the resulting file size against `TRACE_MAX_BYTES`.

## Proof

- **Run records on disk:** actual `helpers.jsonl` lines and `run.json` `helpers[]` entries showing recorded helper starts and model IDs, plus before/after byte sizes of `observability.duckdb` showing `pruneRunTraces` enforced `TRACE_MAX_BYTES`.

## Charters

N/A — headless machine feature.

## Gotchas

- `observability.duckdb` allows one writer at a time; run `scripts/call-models.ts` only after the session closes or on a copied trace file.
