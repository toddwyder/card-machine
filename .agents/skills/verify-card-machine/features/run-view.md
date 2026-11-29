# Run view

## Sub-features

- Top warning banner for `stuck`, `burning_fast`, `stopped`, `ended_unknown`, and `quota_low`
- Running card panel with card title, current stage (largest text), step rail (`step N of M`), running time, tokens, and labelled dollar estimate
- Subscription quota bars showing percent left, reset date, low-quota outline, or `Reading failed, unknown` with failure reason
- Live updates without refresh as the session's record changes, plus the idle screen that offers Start when nothing is running
- Responsive stacking on a 390px phone viewport with zero horizontal overflow

The step list and stage come from the session's to-do list (`state.db`), not from helper cards: #30 removed them, so the panel carries no helper section and `article[data-state]` matches nothing.

## How to get to it (user POV)

Open `/control/` on Mission control (`http://127.0.0.1:4315/control/` in local e2e runs). No sign-in is required.

## Driving it with e2e

- Test file: `tests/run-view.e2e.ts`, with `prepare({ scene, readings })` from `dashboard/tests/flow-fixture.mjs`
- Key landmarks and locators:
  - `screen.getByRole('banner')` containing `Mission control`
  - `screen.getByRole('region', { name: 'The running card' })` (or `'Nothing running'` when idle)
  - `screen.getByRole('heading', { name: 'Subscriptions' })`
  - `[data-kind="<warning>"]` for warning banners
  - `li[data-subscription="<id>"] [data-window="<five_hour|weekly>"]` for subscription bars
  - `ol[aria-label="The run's N steps"]` for the rail and `[aria-current="step"]` for the marker

## Proof

- Every stage/step state (`pending`, `in_progress`, `completed`, `skipped`) and warning (`stuck`, `burning_fast`, `stopped`, `ended_unknown`, `quota_low`) renders with its distinct border style and shape mark on laptop (`1280×720`) and phone (`390×844`) viewports.
- Live token updates appear without page reload after `recordSpend(...)`; the panel's token text is one string with the money, so match it with a regex.
- Subscription bars match `/control/api/run-view` and failed readings render `Reading failed, unknown` with the failure reason.

## Charters

run-view-shapes|web|skeptic|Verify every Run view step pill, warning banner, and subscription bar reads clearly on laptop and 390px phone viewports with no overflow or clipped text.

## Gotchas

- Fixture scenes pin `TZ=UTC` and `RUN_VIEW_NOW` in `dashboard/tests/start-server.mjs` so durations and reset dates are deterministic.
- `dashboard/tests/flow-fixture.mjs` writes to `dashboard/tests/test-results/flow/`, so the suites run with a single worker.
- The page polls every 2s; assert against `/control/api/run-view` after waiting, not on one immediate read.
