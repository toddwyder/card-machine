# Path forward — plan (agreed with Todd, 23 Oct 2026)

> **Replaced on 8 Dec 2026.** This plan describes the old design. The machine now follows the pstack diagnosis brief (one stock Mastra Code session per card, pstack's playbooks inside it) and JUL-314 (keys). Kept for history only.

Working document. Each line is a decision Todd agreed in conversation.

## 24 October decisions (Todd)

- Deployment safety is dropped. The updater as sole service starter, its ownership of the Tailscale route, its test and its proofs are not built.
- Clean-up is one pull request with no card. Settled scope: the no-fakes CI check; the four writing-for-agents rules as one script that triage runs before showing Todd a brief; removal of live server-state descriptions from the setup notes; confirmation that Start's admission check accepts the current triage card shape by running it on JUL-263; this plan update.
- GitHub merge protection moves to the UAT-and-merge card (order of work 8).
- The pstack folder move, the framework-lint fix and the Code review column removal are cut.
- The dashboard is being built: it went through the requirements process on 27 Oct 2026 (Todd). The Linear board flow stands as written, without the Code review column change.

## Standing rule
- Every correction is fixed as high in poteto's inverse pyramid as it will go ([inverse-pyramid.md](../principles/inverse-pyramid.md)). Writing it into a file and hoping the agent follows it is not a fix.

## Roles (named by job, not by model)
- **Todd**: ideas, settling cards, UAT, approving retro lessons.
- **Planner agent**: works with Todd at the Idea step. Any frontier paid model can fill it.
- **Machine**: runs one pstack session per Ready card (orchestrator + coder), then the steps after the PR.
- **Advisor**: checks evidence against what Todd actually uses, helps Todd think, keeps retro notes. Instructions to the planner agent are fixed one-liners.

## Flow of a card
Revised 29 Nov 2026; the details are in [29 November decisions](#29-november-decisions-todd-one-press-runs-the-card) and [30 October decisions](#30-october-decisions-todd-the-connected-path).

| Step | What happens | Who |
|---|---|---|
| Idea | Talk it through with `wayfinder` (big work), `grill-with-docs` (sharpen a plan; writes glossary) or `triage` (writes the card, including its UAT steps); `/recall` first to catch up on past attempts | Todd + planner agent |
| Settle | Todd reads the card and says "settled"; it moves to Ready | Todd |
| Start | Todd presses Start on the card; that press is the operator's go, and the run is Autopilot-full as pstack writes it | Todd |
| Build, verify, merge | One Autopilot-full run carries the card to its end: owners build each pull request in its own worktree, independent verifiers give per-criterion verdicts, and an owner merges once the verdicts pass against the current main. The Run view names the playbook's own stage and step the whole way | Machine |
| Preview | The candidate runs at its own address | Machine |
| Smoke test | The whole regression suite runs on the preview | Machine |
| Live check | The live address serves the merged commit and the regression suite passes there; the card goes Complete | Machine |
| UAT | Todd follows the card's UAT steps on what is live | Todd |
| Retro | Retro on every card; `/correct` when the card went wrong; metrics recorded; clean-up | Machine |

A run that cannot finish stops and names the check it stopped on, on the Run view and on the card. Nothing waits on Todd unless the run stopped (Todd, 29 Nov 2026).

## Pre-plan retired (11:17)
- Retired as a skill: its parts are covered by `wayfinder` / `grill-with-docs` / `triage` at the Idea step, by pstack at build (`how`, `architect`, prototype, prove-it-works, formal verification), and by learning tests in CI.
- Kept: `triage` writes cards; Start's admission check refuses a card that doesn't qualify (structure, not prose); Todd's "settled" gate.
- Two Todd rules lose their only text home and need a pyramid home: (1) no fake outside services in tests → CI check (built in the 24 Oct clean-up); (2) acceptance criteria describe what Todd needs → triage's "behavioral, not procedural" brief rule, which `scripts/check-agent-brief.ts` enforced until PR 1 removed it with the old machine; the rest is judged at settle.
- If problems appear that pre-plan used to catch, the fix goes higher in the pyramid, not back into a procedure.

## Staging and smoke test (11:19–11:38)
- **Julia app cards:** on every PR, CI runs the regression suite against that PR's Vercel preview: every saved automated test, including the new card's. A failure sends the card back to the build. Todd never sees a broken preview.
- **Regression suite:** one automated test per feature, written by the builder as part of the build (pstack already writes tests for the acceptance criteria). Saved in the repo, so it joins every future run. One thing per feature, nothing else to keep in step.
- **`verify-julia`:** keeps pstack's verification-skill shape, but becomes generic: how to point the suite at a preview address, plus hand exploration when something can't be automated. Rewritten for Linux; its feature map loses the step-by-step driving recipes. Today's two features already have automated tests (`tests/home.spec.mjs`, `tests/release.spec.mjs`).
- **Machine cards:** staging is the proof itself, run on the server through Todd's Tailscale address (retro fix 1).

## Skill names (11:38–11:40)
- Installing pstack on 22 Oct overwrote Pocock's `tdd` and `teach` in `.agents/skills`; `.claude/skills` still has Pocock's, so the same name means different things per agent.
- Decided: retire Pocock's `tdd` and `teach`; pstack's versions everywhere. (pstack `teach` = explain a piece of work plainly; agents never start it themselves; it can explain an already-found root cause, while finding one is the debugging skills' job.) Pocock's `ask-matt` reference to `/teach` changes too.
- Structural fix: CI fails if two installed skills share a name. The separate pstack folder is cut (24 Oct).

## Card shape (Todd, 24 Oct)
- A card is a short Outcome of one or two sentences plus the acceptance criteria describing what Todd sees, as many as the card needs; pstack slices a large card when it plans the build (Todd, 28 Oct; the five-criteria limit is lifted). Each slice is a Linear sub-issue of the card, in order, with that slice's done-means; the card completes only when its last sub-issue does (Todd, 29 Oct).
- Requirements, Contracts, Proof and Out of scope sections are retired. A constraint that matters to Todd, including how something must be proven, is written as a criterion.
- Triage writes that shape. (Start's admission check was removed with the old machine on 26 Oct.)

## Evidence check (12:09–12:12, revised 24 Oct)
- **Is the evidence there:** **dropped** (Todd, 24 Oct). No evidence index. The reviewer reads the proof folder for the exact candidate commit; a missing or thin proof folder is a failed criterion, not a separate gate. The "evidence is there" card is dropped.
- **Is the evidence right** (does it prove each criterion where Todd uses it): **kept** (Todd, 12:12; inputs settled 24 Oct). Wrong-but-present evidence got past pstack and the builder's report twice on 23 Oct and was stopped only by the advisor's human review. The machine starts a review after each build, by an agent other than the builder, whichever company made either agent; input is only the card's criteria and the proof folder; per-criterion verdict (proven / not proven / wrong thing tested), each verdict naming its proof file. A first failure moves the card to **Remediation** for one round of defect fixing, then a fresh review; a second failed review runs poteto's **Investigation** playbook for the root cause, then the card stops. At most two reviews. This is JUL-252's job.
- **Playbook adherence (Todd, 25 Oct):** every build and remediation run records the playbook it must follow (a build: the playbook named by its card label; first remediation: Bug fix; second: Investigation). The evidence review receives the required playbook's text with the run's checklist and candidate diff. A run whose checklist follows a different playbook, or whose work skips its steps, is marked unproven and takes the ordinary failed-review path. A step the host scoped out, such as publishing, is not skipped work. The evidence review reads the card's current text from Linear each round, not the copy saved at Start.
- **Checkpoint (Todd, 12:12):** after five cards have been through the review, look at what it actually caught (real catches vs noise, cost) and decide again whether to keep it. Todd's later decision over the saved review results; JUL-252 delivers no report. (Todd, 24 Oct)
- `/interrogate` stays inside the build as pstack's code review (it reviews the diff, not the evidence). Its adversaries must prove every finding with a run against the real code, so a finding it reports comes with the command and the output that shows the break, and it still applies nothing itself.

## UAT (11:40–12:13)
- A card gets UAT **only if it changes something Todd uses directly**. Julia app cards always do. Machine cards usually don't, and they merge once the staging proof passes. The card says whether it has household or control-page steps for Todd to try; none = no UAT.
- Once the change is live and the live check passes, the machine tells Todd through Linear (reaches his phone) with: the live address, the card's steps in household terms, a short plain explanation of what changed.
- Accept → the card is done. Send back → Todd writes what's wrong; a new card returns to the build with his note; two send-backs stop that change (existing stop rule).

## Merge (12:14)
- The machine merges on its own once every gate passes: CI green (GitHub merge protection), evidence review passed, staging and smoke test passed. Nothing waits on Todd before a merge; he tries the change after it lands. The trial-era rulebook line "Todd decides the merge" goes.
- After merge: **Julia app cards** — Vercel deploys to live Julia; the machine runs the smoke test against the live site; on failure it reverts the merge and tells Todd. **Machine cards** — the machine updates itself from main and checks itself through Todd's Tailscale address; on failure it rolls back to the previous commit.
- The card moves to Complete only after that final check passes. UAT follows on what is live; a send-back is a new card with Todd's note.

## Failures after Implementation and the board (12:15–12:16)
| Failure | What happens | Stop rule |
|---|---|---|
| Evidence review: a criterion not proven | 1st: card to Remediation for one round of defect fixing, then a fresh review. 2nd: Investigation playbook for the root cause, then stop | 2nd review failure stops the card |
| A checklist follows another playbook, or the work skips its steps | The evidence review marks every criterion unproven | Same as the evidence-review row above |
| Staging or smoke test fails | Back to the build with the failing tests | 2nd proof failure stops the card |
| UAT send-back | A new card back to the build with Todd's note | 2nd send-back stops that change |
| Live check after merge fails | Revert (Julia) / roll back (machine), then back to the build | Counts |
| Cap reached | Card stops where it is | Is the stop |
- Every send-back reruns everything after the build (evidence review, staging/smoke, and UAT again on what is live): changed code voids earlier passes.
- A stopped card stays in its column; Todd gets a Linear notification with a plain explanation, the root cause, and a restart plan for his OK (existing stop rule).
- **Board:** the Linear board flow stands as written: Triage, Backlog → Ready → Implementation → Evidence review → Staging/smoke test → Merged → (UAT) → Complete; Canceled, Duplicate. **Remediation** is kept for sent-back cards so retries show at a glance. The Code review column stays (its removal is cut, 24 Oct). The dashboard is being built (Todd, 27 Oct 2026).

## Retro and learning (12:18–12:21)
- **Automatic retro:** after every merge the machine starts a retro run (same trigger as the verification upkeep). It runs pstack's `/correct` on the card's history: evidence-review findings, failed checks, UAT send-backs, and Todd's corrections from the advisor's retro notes. Output: a PR of checks and code fixes, each as high in the pyramid as it will go, each shown failing on the real past mistake.
- **Our own retro:** findings from Todd + advisor retros (like the 23 Oct JUL-231 retro) go into the same process and the same approval.
- **Approval (Todd, 12:18):** a retro PR waits for Todd's approval before it goes through. It changes the environment every future card runs in, which is where human review has the most leverage (poteto). The PR carries a plain-English list per fix: the mistake it came from, what the check does, what it would now block. The advisor checks the code side (each check really shown failing on the past mistake). Todd approves the lessons; the PR merges only after his yes.
- **Other learning pieces:** `/recall` at the start of the Idea step (planner agent catches up, including failed and reverted attempts); `/eval` when a skill changes (blind test that the change helps); `/reflect` not used routinely (produces mostly prose edits); pstack's decision log stays automatic.

## Models and money (12:23)
- Connect both **paid subscriptions** through Mastra Code's stock sign-ins (alongside CommandCode); settled, not reopened.
- **Retire the $0 trial rule.** Every model is counted at its published API price (subscriptions included, though they aren't billed); every model needs a price and bounds or it's refused.
- **Cap: retired (Todd, 25 Oct).** Money never stops a card. Spend is recorded and reported per card from settled actual usage at published API prices; subscriptions are counted at the same prices. The earlier $10 cap, the $2 reservation gate, the per-card `cardCeilings` override and the priced-accounting block are gone. The JUL-252 rerun measured $1.223852 after eight paid requests before its reservation gate stopped it, which is the measured floor this review used. A build stops only after 15 minutes with no activity, or pauses on a runaway or a provider that stays down; a pause keeps its work, posts a Linear note, and can be continued. *(Superseded by Todd's 9 Nov decision per JUL-360: a build slice stops at its caps and exploration gates, as JUL-360 proved (its proof is in git history, since the per-card folders left the tree); caps are enforced as hard ceilings on real calls.)*
- **Model split:** paid models for the main session, hardest work, everyday coding, swarm workers, and panels; a free model for machinery checks. The evidence review runs on an agent other than the builder, whichever company made either agent.

## Retro fixes from JUL-231
The agreed fixes from the JUL-231 retro are folded into the cards below.

## Order of work (agreed 12:24)
1. Models and money: both subscriptions, $10 actual-spend cap, paid model prices recorded, $0 rule retired.
2. Live view: the dashboard shows the running build’s pstack checklist, ticking off steps as they finish.
3. Deployment safety: dropped (Todd, 24 Oct). The updater as sole service starter, its ownership of the Tailscale route, its test and its proofs are not built. Stale live-state descriptions are removed from the setup notes as part of the clean-up.
4. Clean-up: one pull request, no card (Todd, 24 Oct). Settled scope: the no-fakes CI check; the four writing-for-agents rules as one script, run by triage before showing Todd a brief; removal of live server-state descriptions from the setup notes; confirmation that Start's admission check accepts the current triage card shape by running it on JUL-263; this plan update. Cut: the pstack folder move, the framework-lint fix and the Code review column removal. GitHub merge protection moves to card 8.
5. Evidence review (JUL-252) with the five-card checkpoint. The "evidence there" card is dropped: no index, the reviewer reads the proof folder. (Todd, 24 Oct)
6. Per-task models: pstack's own role lines (main session, hardest tasks, everyday code, search, panels) replace the orchestrator/coder pair, set from JUL-252's actual spend by model and task. One pull request, no card.
7. Julia cards start (Todd, 25 Oct). The machine builds and the evidence review checks the proof; the advisor merges; Todd tries the change on live Julia and says yes.

Deferred until doing it by hand gets in the way (Todd, 25 Oct):
- Staging: regression suite against the Vercel preview; `verify-julia` rewritten for Linux and a given address.
- UAT and merge: notification, accept/send-back, automatic merge, GitHub merge protection, live check, revert/rollback.
- Automatic retro: `/correct` after merge, plain-English list, Todd approves. Waits for a history of real Julia cards.
The clean-up is built by the planner agent in a fresh session. From card 5 on, the machine builds the cards itself (Start's admission check accepts the current triage card shape, confirmed on JUL-263 on 24 Oct, and card 1 lets the machine use paid models); the planner agent shapes cards with Todd.

## 25 October evening decisions (Todd): fresh pstack and Mastra Code

- **Milestone 1 is a Julia card.** Before the machine runs any card, one setup and one practice Julia card are run by hand in Mastra Code on the server, with Todd watching.
- **Start fresh.** pstack is set up as its guide says. Nothing from the old machine's behaviour on top of pstack is carried over unless a real run shows it is needed. The old machine's code stays untouched until milestone 1 passes, then it is deleted.
- **Harness.** Mastra Code's stock coding agent and stock subagents. No custom agents.
- **pstack source.** pstack comes from the `backnotprop/pstack` mirror at commit `fad8d01` (version 0.15.32), not Cursor's copy, because the mirror's harness rewrites are what let pstack run outside Cursor.
- **Models for pstack.** Paid models for all pstack roles and panels, configured in `dashboard/config/roles.json` and by running `/setup-pstack` during the hand run, not written by hand. Budget: medium.
- **At setup.** Accept the generated verification skill, which replaces `verify-julia`. Decline formal verification; JUL-271 owes it. Setup's changes reach `main` through a pull request using pstack's Opening a PR and Babysit; pstack's Autopilot-full lands it. The proof is the generator's end-to-end proof plus a screenshot of the home page taken on the server.
- **JUL-252 is canceled as superseded.** The evidence-review instruction agreed earlier on 25 October is superseded and must not be sent.

## 26 October decisions (Todd)

- **Old machine removed.** Old machine removed from main on 26 Oct 2026, kept at tag `old-machine-final` (Todd, 26 Oct 2026), overriding the 25 Oct "untouched until milestone 1" line.
- **Coordinator chat moves to the paid judgment model.** The coordinator chat moves to the paid judgment model in settings on 26 Oct 2026 because the default orchestrator used 34% of the weekly subscription quota (Todd, 26 Oct 2026). This overrides the 25 Oct coordinator line. The pstack role lines are unchanged.
- **Plan and fast modes follow the chat to settings.** Mastra Code's `plan` and `fast` mode defaults move to paid models in settings for the same quota reason (JUL-274 run, 26 Oct 2026, under the coordinator decision above). See `docs/pstack-deviations.md` rows 7-9.
- **Success is judged against Todd's UAT yes.** A card succeeds when no stop began before Todd's UAT yes on what is live; the wait that ends in the yes is exempt unless it also asked for something else (Todd, 26 Oct 2026, ruling JUL-272 a failure with two stops). Stop pings reach Todd as a Linear reminder, because he will not set up app credentials (Todd, 26 Oct 2026). *Removed 7 Nov 2026 (Todd): about 30 pings in one day were noise; the run view's warnings replace them.*
- **The 15-minute stop and runaway pause leave AGENTS.md.** Both were enforced by the build machine removed in #354; nothing enforces them in Mastra Code, so AGENTS.md now names the scorecard instead (JUL-274 run, 26 Oct 2026). *The scorecard was removed on 7 Nov 2026 (Todd).*

## 27 October decisions (Todd)

- **Todd sees it work.** From now on every piece of work is started and watched from the dashboard, and its proof is something Todd can see working on a screen he uses, without reading code. Work with nothing for Todd to see happens only as an exception Todd approves (Todd, 27 Oct 2026).

## 30 October decisions (Todd): the connected path

These override earlier lines in this file where they differ. Every step below starts by itself: a started card runs to a landed change without stopping (Todd, 30 Oct 2026).

- **Shipping** is the independent review (the old "evidence review"). A fresh agent, never the builder, gets the card's criteria and UAT steps, the exact code and how to run it; never the builder's chat or evidence. It runs the PR itself the way Todd would and decides PASS or FAIL on every criterion, with what it saw. A FAIL gives clear reasons why, which go to Remediation. Its model is the Shipping pick on the Start screen (set in `dashboard/config/roles.json`), run by an agent other than the builder, whichever company made either agent.
- **Remediation.** A first Shipping FAIL moves the card to Remediation; the fix starts by itself through poteto-mode's Bug fix playbook with Shipping's reasons, then a fresh Shipping runs. A second FAIL runs the Investigation playbook for the root cause, covering both the fault in the work and the fault in the process, and the card stops.
- **Preview.** Julia cards: the PR's Vercel preview. Dashboard and machine cards: a second copy of the dashboard running the candidate on the server at its own Tailscale port; the live dashboard on 4313 stays on main.
- **Smoke test.** The whole regression suite reruns on the preview: the `verify-julia` checks for Julia, `dashboard/scripts/lanes.mjs` for the dashboard. A failure goes back to the build.
- **UAT steps live on the card**, in a third section after the criteria, written by triage and settled with the card, so the builder and Prove It Works aim at exactly what Todd will try. Once the change is live, Todd gets a Linear notification carrying the live address.
- **Merge.** Shipping merges as soon as its PASS still covers the current code (the Shipping playbook's patch-id rule); changed code goes back through Shipping. Todd tries the change after it lands, and a send-back is a new card.
- **Live check.** The live address serves the merged commit and the regression suite passes there. Pass: the card moves to Complete and Todd is told the change is live. Fail: the card stops and Todd is notified; nothing rolls back by itself.
- **After merge.** The retro skill runs on every card; `/correct` runs whenever the card went through Remediation, a stop, a rubber stamp or a correction from Todd. `/reflect` is retired. The card's cost, tokens, time, rounds and stops are recorded for Decision support. Clean-up stops the preview copy, deletes the branch and clears the trace detail after the retro; cost rows stay.
- **Every stop is diagnosed.** Each stop, failure, blocker or rubber stamp gets its cause: why it happened, what the process got wrong, and what keeps it from returning. The fix goes through pstack as high in [the inverse pyramid](../principles/inverse-pyramid.md) as it will go.
- **Advisor.** The advisor sees a card only with a PASS and its evidence, after a second FAIL, or when the builder is blocked. It checks each PASS for a rubber stamp; a rubber stamp counts as a FAIL. A blocker's fix goes through pstack as a card.
- **Every change has a card**, corrections included.
- **Built one step at a time.** Each step of the path is built and proven before the next is started: build, Shipping, Remediation, preview, smoke test, merge, live check, UAT after landing, retro.
- **Memory helpers run on Mastra's suggested free default model.**
- **Tests of the machine run on free models only**, never on a real card while the machine change is unmerged.

## 14 November decisions (Todd)

- **Memory model.** Observational memory (observer and reflector) moves out of `price-corrections.json`'s `freeModels` list onto its own `Memory` line in the model picker (`dashboard/config/roles.json`, saved in `~/.config/julia/lead-role-models.md`). Its chosen paid model lives in `dashboard/config/roles.json`, picked after a side-by-side test against two free models on a 33,825-token slice of JUL-362/build-1.
- **Task tools and task list enforcement.** A card's Lead always carries its task tools. During a build, if the Lead starts working without opening a task list, the machine reminds it within its first few steps and stops the card if it still keeps none.
- **Memory failure.** Mastra's `failurePolicy` default (`abort`) stays as installed. When the memory model fails after Mastra's retries, the card stops and its stop report names the memory model and the failure.

## 29 November decisions (Todd): one press runs the card

These override earlier lines in this file where they differ (Todd, 29 Nov 2026).
- **Start runs stock Autopilot-full.** Pressing Start on a prepared card begins pstack's Autopilot-full playbook as that card's whole queue, and the press is the operator's go, so the run never stops to ask who authorised it. No rule is added on top of the playbook; every deviation the harness forces is named in the pull request that caused it.
- **The run works in its own checkout.** Start gives each card run a git worktree off `main`, so mission control's own checkout stays on `main` and clean while the run and its owners work. The worktree is removed when the run ends with nothing unsaved in it; otherwise it stays, and the run's record names its path.
- **The Run view speaks pstack's names.** The stage is the playbook the press began, Autopilot-full, from the first frame, and the steps are the session's own to-do list in the playbook's words.
- **A stop names its check.** A run that stops records the check it stopped on, the Run view says so in the run's own words, and the same words are commented on the card in Linear. This supersedes the 30 October **Merge** line: Shipping no longer merges by itself; Autopilot-full's owner merges once the verifiers' verdicts pass against the current main.
- **Every verdict says who gave it.** A verdict names the agent and the model behind it, apart from the writer's, so Todd can tell a fresh verifier from the hand that wrote the code.
