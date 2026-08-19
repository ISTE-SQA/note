# note-tunnel

The AnyConnect client the desktop app carries, so that a machine outside the university network can
reach a server inside it without the user installing anything (ADR 0048).

It is a separate program, and a separate language, for one reason: **the tunnel carries IP packets,
and turning IP packets into a TCP connection without a TUN device needs a TCP/IP stack in userspace.**
Windows will not give a program a TUN device without administrator rights, and an app that asks for
elevation every time it connects is an app that does not connect automatically. So the packets are
handled here, by [gVisor's netstack](https://gvisor.dev/), and offered to the app as a SOCKS5 proxy on
loopback — which is what makes the claim "only traffic to the server goes through the VPN" literally
true: nothing on this machine's routing table changes, and nothing else can even reach the tunnel.

```
app  --SOCKS5-->  note-tunnel  --netstack-->  CSTP over TLS  -->  gateway  -->  server
```

## Talking to it

Configuration arrives as one JSON object on stdin, and never as arguments: on Windows and on Linux a
process's command line is readable by every other process the user is running, and the password is
the whole point.

```json
{
  "gateway": "vpn2.example.org",
  "group": "",
  "username": "ac000000@uni-stuttgart.de",
  "password": "...",
  "socks": { "username": "note", "password": "<a fresh random string>" },
  "allow": ["note.example.org:443"]
}
```

`allow` is the list of destinations the proxy will dial, and it is required. The SOCKS credential
already stops another program on the machine using the tunnel; the allow list stops _this_ program
being talked into using it as a general way into the university, which matters because the thing on
the other end of the proxy is a browser engine running plugin code.

Status arrives as JSON lines on stdout, one object per line, and logs on stderr:

```json
{"event":"listening","port":49312}
{"event":"up","address":"10.1.2.3","mtu":1399,"dns":["192.0.2.252"]}
{"event":"down","reason":"..."}
```

One process is one session. If the tunnel drops the process exits, and whether to try again is the
supervisor's decision, not this program's — see `src/vpn/tunnel.ts`.

## The two gateways

Nothing about the sign-in is hard-coded, because the university's two gateways agree on almost none
of it:

|               | `vpn1.example.org`           | `vpn2.example.org`                                            |
| ------------- | ------------------------------------ | ---------------------------------------------------------------------- |
| what answers  | a Cisco ASA                          | a load balancer in front of ocserv workers                             |
| first reply   | the login form                       | `302` to `vpn-workerN.example.org`, a different one each time |
| the form      | username, password and group at once | one question per exchange: username, then password                     |
| its own state | an `<opaque>` blob to echo back      | a `webvpncontext` cookie to send back                                  |
| the session   | a `<session-token>` element          | a `webvpn` cookie                                                      |

So redirects are followed, cookies are kept for the length of the exchange, and each form is
answered with the fields it names rather than the fields either implementation happens to want. A
form asking for anything else — a one-time code, say — is refused with the gateway's own wording,
because there is nowhere to ask: this runs before there is a window.

## Building

`node scripts/tunnel.mjs` from `packages/desktop`, which uses a local Go toolchain if there is one and
Docker if there is not. The Windows build is a plain `GOOS=windows go build`: no cgo, one file, which
is the other reason this is Go rather than a C library nobody can cross-compile.
