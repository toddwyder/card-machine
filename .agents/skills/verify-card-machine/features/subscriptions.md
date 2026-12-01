# Subscription quotas

## Sub-features

- `Subscriptions` region on `/control/` listing every configured subscription (`Claude`, `ChatGPT`, `CommandCode`)
- Five-hour and weekly quota window bars with percent remaining and formatted reset date
- Low-quota visual state (`data-state="low"`) when remaining capacity drops below threshold
- Failed-reading fallback (`data-state="unknown"`) showing `Reading failed, unknown` and the failure reason

## How to get to it (user POV)

Open `/control/` on Mission control (`http://127.0.0.1:4315/control/` in local e2e runs) and scroll to the `Subscriptions` section below the running-card or idle panel. No sign-in is required.

## Driving it with e2e

- Test file: `tests/run-view.e2e.ts` (`renders subscription bars matching readings and unknown on failed readings` and `stacks warnings, panel, and bars on a 390px phone with no overflow`), using `prepare({ scene, readings })` from `dashboard/tests/flow-fixture.ts`
- Key landmarks and locators:
  - `screen.getByRole('heading', { name: 'Subscriptions' })`
  - `li[data-subscription="<id>"]` with `data-state="ok" | "low" | "unknown"`
  - `li[data-subscription="<id>"] [data-window="<five_hour|weekly>"]`
  - `role="img"` bar with accessible label `<N>% of this <5-hour window|week> left`
- Live MCP walk: `open_session`, navigate to `/control/`, `observe` the `Subscriptions` region, verify each row's bar labels and `Reading failed, unknown` text against `/control/api/run-view`.

## Proof

- Each bar's accessible percentage and reset date match `/control/api/run-view` (`subscriptions[]`).
- A low-quota subscription triggers both `data-state="low"` on its row and the `quota_low` top warning banner.
- A failed reading renders `Reading failed, unknown` with the failure reason instead of stale or zeroed percentages.
- On the live server, `node dashboard/scripts/quota-live-check.mjs` matches what `/control/api/run-view` displays.

## Charters

subscriptions-readings|web|skeptic|Starting at /control/, check the Subscriptions region to verify every subscription row's percentages, reset dates, low-quota state, and failed-reading fallback match the visible labels and never clip on laptop or 390px phone viewports.

## Gotchas

- Fixture scenes pin `TZ=UTC` and `RUN_VIEW_NOW` in `dashboard/tests/start-server.ts` so reset dates stay deterministic (`23 Nov`, `27 Nov`).
- A subscription without stored credentials reports `Reading failed, unknown` with reason `no stored sign-in`; that is expected in local fixture or unauthenticated environments, not a UI bug.
