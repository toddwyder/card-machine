# Sealing page

Use dummy tokens only. Read no credential and call no external service.

```sh
node --test dashboard/lib/seal/drop.test.ts scripts/server/secret-zero.test.ts scripts/server/host.test.ts checks/trust-root.test.ts
node checks/trust-root.ts
pnpm --dir dashboard exec playwright test seal.spec.ts
```

The Playwright run builds mission control, starts it on port 4315 with the key file and drop directory in a
temporary folder, and drives Chromium. It shows: a dummy sealed in the browser opens through root's `takeIn`, the
dummy is in no request, response, console line or page text, a second send is refused, a script the page did not
ship does not run, and another site cannot post to the route. Capture the line reporter's output.

After a deploy, `https://ovh.tail91f394.ts.net/control/seal` shows the fingerprint in the last deploy report's
`sealedSecrets.fingerprint`. Do not paste a real token to verify.
