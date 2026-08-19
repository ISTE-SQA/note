# 0048 — The VPN is a tunnel for this app, not for this machine

- **Status:** accepted
- **Date:** 2026-08-19
- **Follows:** [ADR 0002](0002-desktop-shell-electron.md), [ADR 0039](0039-the-desktop-app-is-a-local-origin.md)
- **Expected to be removed:** see "When this goes away"

## Context

The server this app is built for lives inside the University of Stuttgart's network, and from
anywhere else it does not answer. The university's answer is a VPN speaking the AnyConnect protocol,
authenticated with a username and a password and no second factor.

There are two gateways, and they agree on almost nothing beyond the protocol's name. `vpn1` is a
Cisco ASA: one form asking for a username, a password and the group `USTUTT` at once, with an
`<opaque>` blob of its own state to echo back, and a session in a `<session-token>` element.
**`vpn2` — the default, and the one people are told to use — is a load balancer in front of
ocserv**: it answers the first request with a `302` to `vpn-workerN.example.org`, a
different worker every time, and the worker then asks one question per exchange, keeping the
half-finished sign-in in a `webvpncontext` cookie and issuing the session as a `webvpn` cookie.

So the client follows redirects, keeps cookies for the length of the exchange, and answers each form
with the fields it actually names. None of that was guessed: both gateways were asked.

The requirement was stated in four parts, and the first two are the ones that decide the design:

1. It is **built in** — nobody installs Cisco Secure Client to use a note-taking app.
2. It carries **only the traffic to the server**, not the machine's.
3. It **connects on its own**.
4. The credentials live in the **operating system's keychain**.

## The decision

A helper program, `packages/desktop/tunnel/`, that speaks AnyConnect to the gateway, runs a
**TCP/IP stack in its own memory**, and offers what it has as a SOCKS5 proxy on loopback. The app
routes its own requests through that proxy and nothing else on the machine can.

```
renderer → local origin → SOCKS5 → note-tunnel → CSTP over TLS → gateway → server
                                   └── gVisor netstack, in userspace
```

### Why a userspace stack, which is the expensive part

The tunnel carries IP packets. Something has to turn them into a TCP connection, and there are only
two candidates: the operating system, via a virtual network interface, or a stack we run ourselves.

The operating system is the obvious one and it fails on the first two requirements at once. Creating
a TUN device on Windows means installing a kernel driver, which means **administrator rights** — so
the app cannot connect on its own, and the per-user installer that needs no elevation (ADR 0002)
would stop being per-user. And a network interface is the machine's, not the app's: routes are
global, DNS is global, and a crash leaves both behind pointing into a university the user has walked
out of.

A stack in userspace has neither problem, and it is what makes requirement 2 literally true rather
than approximately true. **Nothing on this machine's routing table changes.** There is no window in
which the default gateway or the resolver belongs to the university. Other programs cannot reach the
tunnel — not because they are forbidden, but because there is no interface for them to send a packet
to. The proxy is the only door, it is on loopback, and it wants a password that was generated at
launch and exists only in these two processes.

The cost is real and worth naming: an AnyConnect client and a TCP/IP stack are now things this
project owns. The protocol part is about four hundred lines, because CSTP is a small protocol — an
XML exchange, an HTTP `CONNECT`, and then eight-byte frames around IP packets. The stack part is
[gVisor's netstack](https://gvisor.dev/), which is the same one Tailscale ships.

### Why Go

The helper is Go, and it is the only Go in this repository. It buys the thing the rest of the desktop
work has already had to pay for twice: `GOOS=windows go build` produces a Windows executable from a
Linux machine, with no C compiler and no cross-toolchain. This is the same constraint that chose
`node:sqlite` over a compiled database driver — **native modules cannot be cross-compiled for Windows
from here**, and the Docker image that builds the installer cannot grow a second operating system.
The result is one static 8.8 MB file per platform, and `scripts/tunnel.mjs` builds it with a local Go
toolchain or with Docker, so a developer needs neither.

### Two locks, for two different people

- **The proxy password**, fresh at every launch, passed to the helper on stdin and never written
  down. Loopback is not private: without it, every program the user runs would have a way into the
  university network, and `curl --socks5` is the whole exploit.
- **A list of destinations**, which is exactly one: the configured server's host and port. This one
  is about the app itself. The thing on the other end of the proxy is a browser engine running plugin
  code, and the answer to "what could a plugin reach if it got hold of the credential" should be
  "the server, and nothing else on the campus network".

Neither is theatre. The first is the boundary between this app and the rest of the machine; the
second is the boundary between the shell and D4's isolation claim.

### The password

Sealed by `safeStorage` — DPAPI on Windows, the Keychain on macOS, libsecret on Linux — exactly as
the refresh token is, in the same file, and with the same refusal: **if the operating system will not
hold it, it is not written at all.** A Linux session with no keyring gets a message saying so rather
than a university password in a JSON file. It goes into the main process and never comes back out;
the settings pane is told whether one is held, never what it is.

It also survives a change of server, unlike everything else in that file. The VPN describes the route
to a network, not a relationship with a server, and moving the app between two addresses inside the
same university should not ask for it again.

### Connecting on its own

Three settings, and the middle one is the default worth having:

- **Off** — for anyone on the university network, or with a VPN of their own.
- **When it is needed** — open a TCP connection to the server; if it answers, do nothing, and if it
  does not, connect. Asked again every minute, because a laptop is carried through a door. This is
  what makes the tunnel absent on campus without anybody switching it off.
- **Always** — connect at startup and stay connected.

A session that drops is retried with a backoff. A session the gateway _refused_ is not: a wrong
password is wrong every time, and a client that retries one every second locks the account instead of
getting in. The helper marks that case, the app stops, and the reason is what the settings pane shows
until somebody changes something.

### The first run

The setup page has a folded-away second half asking for the VPN, because without it a fresh
installation at home is a dead end: it asks for a server address, cannot reach the one that is
correct, and says so. The tunnel is therefore openable for an address that has not been saved yet —
the one place that is allowed.

## Consequences

- The desktop app carries an 8.8 MB helper per platform. The Windows installer grows accordingly.
- The tunnel is IPv4-only and TCP-only. `vpn2` permits UDP out to the internet, which sounds relevant
  and is not: that is a firewall policy on what may be sent _through_ the tunnel, and what this app
  sends through it is TCP to one host inside the university. The one exception is DNS, which goes to
  the resolvers the gateway names — internal hosts, so it works either way.
- **The gateway's own UDP channel (DTLS) is deliberately not negotiated**, which is a different thing
  again. There is one TLS connection to one server through this tunnel and no realtime traffic, and a
  second path over UDP would be another thing to keep alive through a hotel network that may not pass
  UDP at all. The honest cost: without it this is TCP inside TLS inside TCP, and nested TCP interacts
  badly under loss — both layers retransmit. A modern stack mostly absorbs it and gVisor's is one, so
  the trigger to revisit is concrete rather than theoretical: if syncing is fine on a good network and
  collapses on a bad one, DTLS is the fix, and `vpn2` is the gateway that can carry it.
- A stateful firewall reaps idle flows, so the tunnel proves it is alive: the client answers the
  gateway's dead-peer-detection probes, sends its own keepalive on the interval the gateway asks for,
  and treats two missed intervals as a dead tunnel rather than waiting for TCP to work it out. Without
  that, a laptop left alone over lunch comes back to a connection that looks open and is not.
- Names are resolved **inside** the tunnel, through the resolvers the gateway names. A name in the
  university may not resolve outside it, and one that resolves both ways may resolve to an address
  only reachable from inside.
- A gateway that starts asking for a second factor breaks this, and says so plainly rather than
  failing somewhere in the tunnel. There is nowhere to type one: the tunnel is opened before there is
  a window, and by a process with no UI. The same rule stops a wrong password becoming an infinite
  login: nothing is answered twice, because ocserv responds to a bad password by asking again rather
  than by saying no, and a client that keeps answering locks the account.
- The sign-in has been run against the real `vpn2` with a username that does not exist: it followed
  the balancer to a worker, completed the first step, and reported the gateway's own words —
  "Usernames are st\*\*\*@stud.uni-stuttgart.de or ac\*\*\*@uni-stuttgart.de" — as a refusal that
  will not be retried. **A sign-in with real credentials has not been tried**, and is the one part of
  this that nobody has seen work.
- The helper's tests are Go tests, run by `npm run test:tunnel` rather than by `npm test`, because
  they need a Go toolchain or Docker and `npm run check` must not. They are worth running when the
  protocol is touched: the suite stands up a gateway that answers the real authentication exchange
  and carries real TCP over the real framing, in a second network stack.

## When this goes away

This was asked for with "this feature might get removed in the future, but is currently sadly
necessary", and it is written to be deleted. It is one directory in the desktop package
(`src/vpn/`), one Go program (`tunnel/`), one settings pane, one library module in the client, and
five lines of wiring: an agent for `ws`, a connect for the forwarded socket, a global dispatcher for
`fetch`, a refresh at startup, and a stop at quit. Nothing in the server, the protocol or any plugin
knows this exists. When the server is reachable without a tunnel, delete those and the app is exactly
what it was.
