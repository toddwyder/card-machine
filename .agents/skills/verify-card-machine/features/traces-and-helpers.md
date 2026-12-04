# Existing trace inspection

`scripts/call-models.ts`, relative to this skill, reads an existing session trace and prints the recorded model for each completed call. It is a read-only diagnostic, not a card launcher or trace-pruning service. This build has no helper records or live run view.

## Proof

If this utility changes, run it against an existing closed trace with and without `--each`, and capture the aggregate and per-call output. A missing trace or a trace without completed calls must fail clearly. Do not claim unknown provider/model fields prove routing, and do not launch a card to produce a trace during the rebuild.

Avoid opening a trace held by an active writer. Never delete another session's trace or print credentials while inspecting it.
