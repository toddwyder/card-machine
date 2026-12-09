# The secret zero: getting a key onto the box with nobody at a console

Every other key this machine uses lives in 1Password and is read through the Executor account that needs it.
The 1Password service-account token cannot work that way. It is the thing that reads 1Password, so it cannot
live in 1Password, and it cannot be typed into a terminal: the person typing is on the far side of an SSH
session that agents share, and a paused or failed command can echo its arguments into a transcript. The
revoked token was in that transcript, which is why it is revoked.

So there is one channel that no agent can read and no person has to type, and it rests on a single fact: a
public key can be published in the clear, so ciphertext sealed to it is safe in a public place.

## How it works

1. Root makes a P-256 keypair on the box, once, on the first deploy that runs this file. The private half is
   0400 root in `/etc/card-machine/secret-zero/private-key.json` and never leaves the box. The public half is
   in the deploy result (`sealedSecrets.publishedKey`), which the deploy log already carries.
2. Anyone seals the token to that public key, on their own machine, with
   `node scripts/server/secret-zero.ts --seal <slot> --to <file>` reading the token from stdin. The output is
   an envelope: ciphertext, a nonce, a salt and a one-time public key. No part of the token is in it.
3. The envelope goes into `/srv/card-machine/sealed`. The directory is 1733 — anyone may create a file there,
   nobody may list the directory or replace another's file.
4. The next `card-machine-host deploy` calls `handOverSealedSecrets()`: it opens each envelope, writes the
   plaintext to the root-only path the slot names, and deletes the envelope. The deploy reports what it took
   and what it left, with the reason.

Nothing new reaches sudoers: the deploy is already the one sanctioned way to be root, and opening an envelope
is not a reason for a second verb. Nothing runs on a timer, so the person sealing does not have to coordinate
with anything.

## Sealing in a browser

`https://ovh.tail91f394.ts.net/control/seal` does step 2 for a person with nothing but a browser. The page
fetches the public key, shows its fingerprint, and seals each pasted token with WebCrypto: P-256 ECDH, then
HKDF-SHA256 with `card-machine-secret-zero:<slot>`, then AES-256-GCM with the slot as additional data, which is
the envelope above without a change. The token never leaves the browser; `POST /control/api/seal` receives
the envelope, checks its shape and size, and writes it into the drop directory as `web-<slot>.json`. Root
takes it in on the next deploy, which is the only thing that opens it.

- **Key.** Every deploy writes `/srv/card-machine/secret-zero-public.json` (0644, root): the public key and,
  per slot, `filled` or `empty`. The status is as of the last deploy. The deploy report carries the same key's
  `sealedSecrets.fingerprint`; the page works its own out from the key it fetched, so compare the two before
  pasting a token. A mismatch means the page was not given the key root made.
- **Who may use it.** The routes answer a request carrying `Tailscale-User-Login` for the code owner. Port
  4314 is open to every local user, so that header is a filter for requests that did not come through the
  tailnet and nothing more: anyone on the box can write it.
- **Forged requests.** A POST needs `Sec-Fetch-Site: same-origin`, an `Origin` whose host matches the request, the JSON media type and the
  `x-seal-request` header. A page on another site cannot send them without a preflight, and nothing here grants
  one (Next answers OPTIONS with 204 and no Access-Control headers). A browser that does not send `Sec-Fetch-Site` is refused.
- **Size.** A secret is at most 4096 bytes, a request body at most 16 KiB, read as a stream and cut off at the
  limit. One file per slot: a second send is refused until the deploy has taken the first.
- **No caching, no leaks.** The page, the key and every answer are `no-store`. The server sees only
  ciphertext, and its refusals are fixed sentences that never repeat a request. The page's one script is
  pinned by hash in a Content-Security-Policy that allows no other script and connects only to this origin.
- **Gated.** CODEOWNERS covers the entire dashboard, including layouts, routes, instrumentation, public
  files, package manifests and dependency locks. It also covers root package manifests, dependency locks,
  pnpm configuration and TypeScript configuration. `checks/trust-root.ts` enforces those owners and
  follows the seal entries' relative imports. A route handler does not render a Next layout, but other
  code on the same origin and the build toolchain can replace what the browser receives.
- **Browser lifetime.** The field is cleared before encryption starts, disabled while sending, and cleared
  on `pagehide` and `pageshow`. The request holds ciphertext only. JavaScript strings and browser or OS
  memory cannot be securely erased, and this does not protect against a compromised browser or extension.


"Received" means an envelope is waiting. It does not say who sealed it: see the first-drop limit below.

## Slots

A slot is an exact key in `SLOTS` in `scripts/server/secret-zero.ts` — there is no path built from input, so an
envelope cannot aim the write at a file of its author's choosing. Today:

| slot | credential | what reads it |
| --- | --- | --- |
| `executor-machine/op-sa-token` | `/etc/credstore.encrypted/card-machine.executor-machine.op-sa-token.cred` | the Executor that reads vault "Julia Agents" for the proxy account |
| `executor-verifier/op-sa-token` | `/etc/credstore.encrypted/card-machine.executor-verifier.op-sa-token.cred` | the Executor that reads vault "Julia Verifier" for the checker account |
| `executor-build/op-sa-token` | `/etc/credstore.encrypted/card-machine.executor-build.op-sa-token.cred` | the Executor that reads vault "Julia Build" for the builder |
| `iron-proxy/op-sa-token` | `/etc/credstore.encrypted/card-machine.iron-proxy.op-sa-token.cred` | the egress proxy, which puts a key only on a request it approved ([docs/agents/iron-proxy.md](iron-proxy.md)) |

The file is ciphertext under the host key, not a token: a copy of it is not a copy of the secret, because only
root can decrypt it and systemd does that for the naming unit alone. The credential ID in every file is
`op-sa-token`; the name in front of it is what keeps three units apart.

Adding a destination is a diff in a file the code owner approves, which is the point.

## What protects the token

- **Nothing prints it.** The token arrives on stdin, never as an argument, and the only thing written out is
  ciphertext. A refused envelope is left in the drop directory — it is ciphertext, and its author needs to see
  it was not taken.
- **The slot is authenticated.** It is the AES-GCM additional data on both ends, so an envelope moved to
  another slot fails its tag instead of being written somewhere else.
- **A slot that already holds a token is refused** unless the caller asks to replace it. Sealing needs only the
  public key, so anyone on this box can drop an envelope, and without this rule a later envelope could quietly
  displace a token the owner installed. The deploy never replaces; rotating a token is root running
  `node scripts/server/secret-zero.ts --take --replace` by hand, which is a deliberate act with a person behind
  it, and the new token is in the log as the slot it replaced.
- **The deploy never fails over it.** A handoff that did not open is a handoff nobody has made yet; taking
  mission control down for a token no service reads yet would be worse than waiting.
- **It is silent on stdout.** The deploy job pipes this tool's stdout into the report it parses as JSON, so
  the handoff reports what it took and what it left inside that JSON and prints nothing of its own. A line of
  commentary there would fail a deploy that had already published.

## What it does not do

- It does not close the window before the first drop, and the page does not close it either. Root publishes the key on one deploy, and between then
  and the exchange anyone on the box could race a stranger's envelope in. Every take and every refusal is in
  the deploy log, so this is visible rather than silent; a further step would be to print a fingerprint and
  have the person check it before sealing.
- It says nothing about who may use the token once it is in its slot. That is the credential boundary: 0600
  root over ciphertext, and the one unit that names it takes it through `LoadCredentialEncrypted=`.
- It does not stop a local user from dropping an envelope without the page, or from sending the page's own
  routes a forged `Tailscale-User-Login`. Either one claims a slot first. The deploy log names every take, and
  nothing in this file can tell a stranger's token from the owner's. A check that the installed token authenticates as the expected service account, which the Executor seeding step has still to do, would.
- It does not let an unrelated local user's file at `web-<slot>.json` be replaced: the sticky drop directory
  refuses it, so a squatter can block the page's send for that slot until root clears the file.

## A key outside 1Password

A key this machine uses lives in 1Password or it does not exist. A copy on disk, in an image, in git
history or in a stored transcript is a copy nobody rotates: it survives the rebuild, it rides along in
every backup, and any agent that can read one file has it.

`checks/no-live-keys.ts` reads those four surfaces and names every key it finds by service, file and
fingerprint, never by value. It runs in the server Doctor (`sudo pnpm run server:doctor`) rather than in
CI, because the surfaces belong to a box: a home, a Docker daemon, a run directory, and a git history
that CI has no copy of.

What it reads:

| Surface | How | Why |
| --- | --- | --- |
| `disk` | every file under each home on the box and `/etc/card-machine` | a key in `keys.json` or an `auth.json` is the ordinary case |
| `transcript` | the same walk, named separately for `.codex/sessions`, the Mastra stores and `card-runs/logs` | a key a card pasted into a message is still a key after the run ends |
| `image` | `docker inspect` and `docker history --no-trunc` for every image | what a build puts in an image, it puts there through an instruction or the final environment |
| `history` | `git log --all -p` in the checkout | a key deleted from the tree is still in the commit |

A body has to look random to count, so a symbol table (`user_data_unlock_service`, `ops_unionOne`) is
not a finding, and a file that starts with a NUL byte is skipped unless it is a store or a log. Keys are
named by the first twelve characters of their SHA-256, which is enough to tell two keys apart and safe to
paste into a card.

A finding in a test or a fixture file is reported and does not fail the box. Those files carry a value
they invented, which is how a test for a seal or an envelope works. The report still prints them,
because a real key pasted into a test is exactly the case this check exists for, and the line says
"a test, so probably its own made-up value" so a person can tell the two apart by reading.

THE CHECK FAILS ON THIS BOX TODAY, and that is the finding rather than a bug in it: 77 findings, 5 of
them in test files, over 45 distinct keys. Most are in stored transcripts, which is the expensive half
of the problem. A key that exists in one place and not in 1Password only has to move. A key that was
pasted into a transcript or committed to history has to be rotated at the service, because deleting the
file does not delete the copies.
