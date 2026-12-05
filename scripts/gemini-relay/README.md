# The Gemini route

The Gemini seat runs on the server, but Google refuses the server's address — a call from there
comes back `FAILED_PRECONDITION: User location is not supported for the API use`. So the seat's own
traffic, and only the seat's own traffic, leaves through Todd's home connection instead. This folder
is the small piece that makes that possible: a forwarder that runs on Todd's laptop, `bertha`.

Nothing about Gemini signs in on the laptop, and the laptop runs nothing on the seat's behalf. It
tunnels bytes for one machine.

## What it does

`relay.ts` is one file, run with node 24, no dependencies:

| Request | Answer |
| --- | --- |
| `GET /health` | `{ok:true}`, answered here with no network call. This is how the machine tells a reachable laptop from an absent one, in about a fifth of a second rather than a lost seat turn. |
| `GET /address` | `{address}` — the address the internet sees the laptop at, fetched from the laptop's own connection. The route check compares it with the server's direct address. |
| `CONNECT host:port` | A tunnel to that host, on port 80 or 443 only. Every other port is refused. |

It answers exactly one caller: the address given with `--allow`. It listens on exactly one address,
given with `--listen`. It refuses to start without either, because a forwarder that answers anyone is
an open proxy and one that listens everywhere is usable from the local network.

## Running it on bertha

```sh
node scripts/gemini-relay/relay.ts --listen 100.99.124.34 --allow 100.119.112.9
```

`100.99.124.34` is bertha's Tailscale address and `100.119.112.9` the server's. The laptop needs no
sign-in of its own to do this, and the relay never sees the contents of a request beyond opening the
tunnel.

Two locks, not one:

1. The relay accepts the server's Tailscale address only.
2. A Tailscale ACL on `bertha:4580` lets only the server's node connect at all. That is written in
   Tailscale's own configuration by the operator, not here.

## What the machine does with it

`machine/gemini-seat.ts` sets `HTTPS_PROXY` to the relay for the `agy acp` process it starts, so the
Antigravity CLI's traffic — and nothing else on the server — takes that route. If the relay cannot be
reached, `ask_gemini_seat` answers `waiting` with a retry time, tells Root, comments on the card once
an hour, and never hands the seat another model's answer.

## What the route check proves

`checks/gemini-route.ts`, run as the last step of a card run:

- the seat answers on the model line the models file names, with every tool refused;
- the address the relay reports is not the server's own address, and the seat's own answer proves
  the route — the server is refused outright when it calls Google directly;
- with the relay unreachable the tool returns `waiting` and starts no turn;
- the isolation bundle comes back with no file content and no command output;
- the turn's folder is gone afterwards, because the unit manager took it away.
