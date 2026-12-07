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

## Slots

A slot is an exact key in `SLOTS` in `scripts/server/secret-zero.ts` — there is no path built from input, so an
envelope cannot aim the write at a file of its author's choosing. Today:

| slot | path | what reads it |
| --- | --- | --- |
| `executor-machine/op-sa-token` | `/etc/card-machine/executor/machine/op-sa-token` | the Executor that reads vault "Julia Agents" for the proxy account |
| `executor-verifier/op-sa-token` | `/etc/card-machine/executor/verifier/op-sa-token` | the Executor that reads vault "Julia Verifier" for the checker account |
| `executor-build/op-sa-token` | `/etc/card-machine/executor/build/op-sa-token` | the Executor that reads vault "Julia Build" for the builder |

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

- It does not close the window before the first drop. Root publishes the key on one deploy, and between then
  and the exchange anyone on the box could race a stranger's envelope in. Every take and every refusal is in
  the deploy log, so this is visible rather than silent; a further step would be to print a fingerprint and
  have the person check it before sealing.
- It does not give the sealing person a browser. The same three steps work in WebCrypto — P-256 ECDH, then
  HKDF-SHA256 with `card-machine-secret-zero:<slot>`, then AES-256-GCM with the slot as additional data —
  which is why the curve is P-256 rather than the smaller X25519 node also has. A mission-control page can
  come later without changing the envelope.
- It says nothing about who may read the token once it is in its slot. That is file ownership: 0400 root, and
  the unit that needs it takes it through `LoadCredential=`.
