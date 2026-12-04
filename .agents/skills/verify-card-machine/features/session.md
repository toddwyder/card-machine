# Mission control and stopped Start

## Current behavior

`dashboard/app/page.tsx` renders Mission control, the message `Cards are stopped for the rebuild.`, and a disabled Start button. `dashboard/app/api/start/route.ts` returns HTTP 503 for every POST with the same error and `cache-control: no-store`. It does not query Linear or launch a process.

## Proof

Run `node --test dashboard/app/api/start/route.test.ts` for repeated endpoint refusals. Build the dashboard and drive an isolated instance with the shared e2e skill. Capture the stopped screen, disabled button, and repeated POST responses. Compare process/unit snapshots before and after the requests to prove nothing starts. Keep the live mission control service untouched before merge.

Use `e2e.config.ts` and `dashboard/tests/start-server.ts` for the isolated instance. No session-record fixture or configured model is needed. A real card start is forbidden during the rebuild.
