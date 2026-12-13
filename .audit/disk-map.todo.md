# disk-map (feature playbook)
## Arena (step 4 via arena)
- [x] Frame: brief .audit/arena-brief.md; rubric: (1) no new agent power, sandbox read-only; (2) deploy never fails/rolls back from report, no paths on stdout/stderr; (3) hardlinks once, reconciliation fields right; (4) behavioural tests, checks pass; (5) smallest readable diff
- [ ] Fan out (claudeAgent opus medium, codex gpt-6.2-sol medium, commandcode deepseek flash)
- [ ] Cross-judge (commandcode deepseek, first non-Claude in pool)
- [ ] Pick
- [ ] Graft
- [ ] Verify

## Feature playbook
- [x] 1. Trace the affected subsystem. — host.ts deploy, sudoers (6 verbs), loader, trust-root, no-sweeps scans machine/ only
- [ ] 2. `architect` for the shape. (shape arena running: claude + gpt runners, deepseek judge next) — DiskReport {filesystem, countedBytes, openDeleted, gapBytes, unreadable, items[], docker, ext4, refusals[]}; deploy-time report, no new sudo verb
- [x] 3. Write the throughput checkpoint as four todo items. A dimension that genuinely does not apply (single file, no fan-out) keeps its item with `n/a: <reason>` rather than being dropped:
  - [x] Blocking first steps: sandbox experiment done (setpriv nobody+dac_read_search reads, write/rm/mkdir refused)
  - [x] Independent workstreams: n/a: one module plus one call site
  - [x] Shared mutable state: n/a: delegate is the only writer; lead writes nothing meanwhile
  - [x] Smallest safe decomposition: one worker, code-coupled
- [ ] 4. Delegate code-writing to a subagent using your configured feature model
- [ ] 5. Verify on the matching surface. "Inconclusive" or wrong-surface is not a pass. Flag it. — tests, check:before-push; after merge: report on box, refusals, verify, units
- [ ] 6. Rebase into small, ordered commits. Stack follow-ups.
- [ ] 7. If the design is contested, `interrogate` before shipping. — not contested so far
- [ ] 8. Run **Opening a PR**.
