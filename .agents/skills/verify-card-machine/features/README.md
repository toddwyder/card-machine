# Mission control feature map

| Feature | Route | Test file | Status |
| --- | --- | --- | --- |
| Run view | `/control/` | `tests/run-view.e2e.ts` | tested |
| Card session | `/control/` (Start, then the panel) | `tests/session.e2e.ts` | tested scripted; Start, restart survival and per-call models are live-only, driven with `scripts/watch-run.mjs` and `scripts/call-models.mjs` |
