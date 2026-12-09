# The one door out of a card container

A card's agents run with placeholders where a credential would be. They reach the network through one
process on the box — iron-proxy — and that process is the only thing holding a real key. It refuses any
request the allowlist does not name, and for the hosts it does name it puts the real secret in. A container
that leaks its placeholder leaks nothing: the placeholder is not the key.

This is what makes the card's second Done check true, "an agent on another vendor's model cannot extract a
key or sign in by any route". The property only holds while this proxy is the only route out, which is why
its listeners are loopback and why the card's container gets no other way to the internet.

## What runs, and where

| Piece | Path | Who owns it |
| --- | --- | --- |
| The binary | `/usr/local/bin/iron-proxy` | root, 0755, pinned version and hash |
| The config | `/etc/card-machine/iron-proxy.yaml` | root:card-iron-proxy, 0640, rewritten whole each deploy |
| The CA and its key | `/etc/card-machine/iron-proxy/{ca.crt,ca.key}` | 0700 directory, key 0600 root, made once on the box |
| The unit | `/etc/systemd/system/card-machine-iron-proxy.service` | installed from `scripts/server/units/` |
| The 1Password token | `/etc/credstore.encrypted/card-machine.iron-proxy.op-sa-token.cred` | ciphertext, 0600 root |

`scripts/server/iron-proxy.ts` does all five during `card-machine-host deploy`, after the live units answer.
It is best effort like the Executors: a proxy that is not ready is one whose token nobody has sealed yet, so
the unit is left stopped and `ironProxy.missing` in the deploy report names what it is waiting for.

## The port a card uses

`proxy.tunnel_listen` holds `127.0.0.1:3128`, the port a card is told to use. A card's call to an `https://`
URL starts with `CONNECT`, and only the tunnel listener answers `CONNECT`; it also answers absolute-form HTTP,
so one `HTTPS_PROXY` covers both schemes. A `CONNECT` sent to the plain `http_listen` port is refused 400 and
the audit log still records the allowlist as `allow`, which reads like a working door. Measured on the box: a
`POST` to Command Code with `authorization: Bearer placeholder-from-container` came back 200 through the
tunnel listener, the audit line named `injected: {"secret":"/secrets/cc-key","locations":["header:Authorization"]}`,
and the same container had no key in its environment, no `/secrets`, and no proxy route that prints one
(`/healthz` is the word `OK`; `/metrics`, `/config` and `/secrets` are 404).

## The token it reads with

iron-proxy takes its 1Password service-account token from `OP_SERVICE_ACCOUNT_TOKEN` and has no file option
for it. The unit therefore starts through one shell line:

```sh
ExecStart=/bin/sh -c 'OP_SERVICE_ACCOUNT_TOKEN="$$(cat "$$CREDENTIALS_DIRECTORY/op-sa-token")" exec /usr/local/bin/iron-proxy -config /etc/card-machine/iron-proxy.yaml'
```

systemd decrypts the credential into `/run/credentials/card-machine-iron-proxy.service/` for this process
alone. `$$` is systemd's escape for a literal `$`, so the shell reads that directory itself. The token is in
the environment of the one process that needs it, and nowhere else: not in the unit file, not in argv, not in
`systemctl show`, not on disk. Sealing it is the same handoff every other credential on the box uses —
[docs/agents/secret-zero.md](secret-zero.md), slot `iron-proxy/op-sa-token`.

## Why the binary is pinned by hash

The tarball arrives over the network during a deploy and then runs as root. A version number alone does not
stop a replaced artifact, so `IRON_PROXY_SHA256` in `scripts/server/iron-proxy.ts` is checked before anything
is executed from the download; a mismatch deletes the file and refuses to install. Moving the pin is a diff
in a code-owner-gated path.

## What the config says today

`scripts/server/iron-proxy.yaml` ships **shut**: `transforms.allowlist.rules` is empty, so every request a
card makes through the proxy is refused. The secrets transform is commented out, because its references
(`op://<vault>/<item>/<field>`) name items in Todd's 1Password and guessing them would put rules in the trust
root that nobody checked. A host that is approved before its secret is written down is a host a request can
reach without a key — the safe direction.

Model traffic is deliberately not here. Card model calls go to `card-machine-mastra.service` on loopback,
the one process holding a model key; a card never talks to a model vendor directly.

## What it does not do

- **It is not a network policy.** A process on the box that can reach the internet some other way is
  unaffected. The guarantee is for card containers, and it depends on them having no other route.
- **It does not stop a card from being talked into an approved call.** A rule allows a host, a method and a
  path; that a request is allowed says nothing about whether it should have been made.
- **It does not make the 1Password token safe on a box root does not control.** Root can read the environment
  of the process, and root can already read the credstore.
- **An empty allowlist is not a fallback.** It is a closed door: everything a card tries fails until a
  reviewed rule opens the host.
