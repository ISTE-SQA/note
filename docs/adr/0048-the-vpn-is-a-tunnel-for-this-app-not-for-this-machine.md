# 0048 — The VPN is a tunnel for this app, not for this machine

- **Status:** superseded on 2026-10-15 — the built-in VPN was removed, and nothing replaces it. Kept as
  the record of what was built and why; nothing below describes the app as it is now.
- **Date:** 2026-08-19
- **Revised:** 2026-10-15
- **Related:** [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md), [0101](0101-installers-and-updates-come-from-the-instance.md)

## Removed (2026-10-15)

The VPN was no longer used, so all of it went, as the last consequence below said it would: the Go
helper (`packages/desktop/tunnel/`, `scripts/tunnel.mjs`, `npm run tunnel:build` / `test:tunnel`),
`src/vpn/`, the `route` the origin's WebSocket forward and the sync gateway took, the start-up route
decision and its ~4 s "does the server answer directly" probe on every launch and every return to the
app, the first-run page's VPN half and the `vpnRequired` build default (`--vpn`, `NOTE_VPN_REQUIRED`),
Settings → VPN and `client/src/lib/vpn.ts`, the `vpn` / `onVpnChanged` bridge methods, and on Android
the tunnel in the APK, `VpnIdleWorker`, the DNS servers handed to it and the `downloading` message that
only kept it up. The Go stages left both container builds. A session file that still holds the VPN's
settings and sealed password has them dropped the first time it is read.

A server that is only reachable from inside a network now needs the machine to be on it — a VPN of
the machine's own, if that is how it gets there.

## Context

The server this app is built for lives inside the University of Stuttgart's network, and from
anywhere else it does not answer. The university's answer is an AnyConnect VPN, authenticated with a
username and a password and no second factor.

The two gateways agree on little beyond the protocol's name. `vpn1` is a Cisco ASA: one form asking
for username, password and group `USTUTT` at once, an `<opaque>` blob to echo back, and a session in a
`<session-token>` element. **`vpn2` — the default, and the one people are told to use — is a load
balancer in front of ocserv**: it answers with a `302` to a different `vpn-workerN` every time, and the
worker asks one question per exchange, keeping the half-finished sign-in in a `webvpncontext` cookie
and issuing the session as a `webvpn` cookie. So the client follows redirects, keeps cookies for the
exchange, and answers each form with the fields it names. Both gateways were asked; none of this is
guessed.

The requirement: **built in** (nobody installs Cisco Secure Client for a note-taking app); carrying
**only the traffic to the server**; **connecting on its own**; credentials in the **operating
system's keychain**. It came with "this feature might get removed in the future, but is currently
sadly necessary".

## Decision

**A helper program, `packages/desktop/tunnel/`, speaks AnyConnect to the gateway, runs a TCP/IP stack
in its own memory, and offers it as a SOCKS5 proxy on loopback.** The app routes its own requests
through it and nothing else on the machine can.

```
renderer → local origin → SOCKS5 → note-tunnel → CSTP over TLS → gateway → server
                                   └── gVisor netstack, in userspace
```

- **A userspace stack, not a TUN device.** A TUN device on Windows needs a kernel driver and
  administrator rights, which breaks connecting on its own and the per-user installer; and an
  interface is the machine's — global routes and DNS, left behind pointing into the university after a
  crash. In userspace **nothing on the routing table changes** and other programs have no interface to
  send a packet to. The stack is [gVisor's netstack](https://gvisor.dev/); the CSTP part is about four
  hundred lines.
- **Go**, the only Go in the repository, because `GOOS=windows go build` cross-compiles from Linux with
  no C toolchain — the same constraint that ruled out native Node modules. One static ~9 MB binary per
  platform, built by `scripts/tunnel.mjs` with a local Go toolchain or Docker.
- **Two locks, for two different people.** A **proxy password**, fresh every launch, passed to the
  helper on stdin and never written down — loopback is not private, and `curl --socks5` is the whole
  exploit without it. And **a destination allow-list of exactly one**: the configured server's host
  and port, so a plugin that got hold of the credential could reach the server and nothing else on
  campus (D4).
- **The password is sealed by `safeStorage`**, in the session file beside the refresh token, with the
  same refusal: **if the OS will not hold it, it is not written at all.** It never leaves the main
  process; the settings pane learns only whether one is held. It survives a change of server — it
  describes a route to a network, not a relationship with a server.
- **Three modes** (`VpnMode` in `src/vpn/settings.ts`): `off`; `auto` — if the server answers
  directly do nothing, otherwise connect, and ask again every minute because a laptop is carried
  through a door; `always`. A dropped session is retried with backoff. **A session the gateway refused
  is not retried**: ocserv answers a wrong password by asking again, and a client that keeps answering
  locks the account. The reason is what the pane shows until somebody changes something. Nothing is
  answered twice, so a gateway that starts asking for a second factor fails plainly.
- **The launch does not wait for the tunnel.** It decides beside the origin (`routing` in `core.ts`);
  only the shell check behind the window waits for the decision ([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)), and a tunnel that
  comes up later nudges the socket.
- **The first-run page** has a folded-away VPN half, and the tunnel may be opened for an address that
  is not saved yet — the one place that is allowed, since otherwise a fresh install at home is a dead end.
- **On the phone** ([0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md)) the same tunnel runs, and is put down five minutes after the app
  leaves the screen (`VpnRoute.hold`, `idle`) and refused on a metered connection that was not
  allowed (`metered`): a university gateway counts sessions.

## Consequences

- **IPv4 and TCP only**, except DNS: names are resolved **inside** the tunnel through the resolvers the
  gateway names, since a university name may not resolve outside, or resolve to an address reachable
  only from inside.
- **DTLS is not negotiated.** One TLS connection to one host, no realtime traffic, and hotel networks
  may not pass UDP. The cost is TCP inside TLS inside TCP, which behaves badly under loss. The trigger
  to revisit is concrete: sync fine on a good network and collapsing on a bad one — then DTLS is the
  fix, and `vpn2` can carry it.
- The client answers dead-peer-detection probes, sends keepalives on the gateway's interval, and treats
  two missed intervals as a dead tunnel, so a laptop back from lunch does not sit on a connection that
  looks open and is not.
- A sign-in has been run against the real `vpn2` with a nonexistent user: it followed the balancer,
  completed the first step and reported the gateway's own words as a refusal. **A sign-in with real
  credentials has not been seen working here.**
- The helper's tests are Go tests, run by `npm run test:tunnel`, not by `npm test` or `npm run check`,
  because they need Go or Docker. They stand up a gateway that answers the real exchange and carries
  real TCP over the real framing.
- **Written to be deleted.** `src/vpn/`, `tunnel/`, one settings pane, `client/src/lib/vpn.ts`, and the
  wiring — an agent for `ws`, a connect for the forwarded socket, a global dispatcher for `fetch`, the
  route decision at start-up, a stop at quit — plus the phone's hold. Nothing in the server, the
  protocol or any plugin knows it exists. When the server is reachable without it, delete those.

## History

- 2026-08-19 — A built-in AnyConnect tunnel with a userspace stack behind a locked loopback SOCKS5 proxy (was ADR 0048).
- 2026-09-22 — The Android app carries the tunnel too, idled after five minutes off the screen (see [0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md)).
- 2026-09-23 — The origin no longer waits for the tunnel's first decision; the shell check does (was part of ADR 0215).
- 2026-10-15 — Removed: the tunnel, its settings, its build steps and the phone's hold are gone; the record is kept, superseded.
