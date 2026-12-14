# 0216 — What the wire carries is compressed, and an unchanged answer is not sent again

- **Status:** accepted
- **Date:** 2026-09-23
- **Related:** [0101](0101-installers-and-updates-come-from-the-instance.md), [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md)

## Context

"Note consumes way too much internet": a RocketChat room already on the machine cost megabytes to
open again. Measured on the development stack with a room of 1,500 messages and 86 people, in a
browser tab: signing in moved 20.2 MB, the first open of the room 1.4 MB, and every switch back to it
1.15 MB.

Three things were true at once, and each multiplied the others:

- **Nothing on the wire was compressed.** The API is JSON, the socket carries JSON and Loro exports,
  the plugins' code is JavaScript. `@note/compression` was only used for storage at rest
  ([0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md)).
- **Nothing carried a validator.** A re-read of an unchanged answer was the whole answer again, and the
  shell re-read the registry, the container types and a rail of rooms several times per load.
- **Some reads asked for far more than they used.** Opening a room listed its entire transcript to
  find the composer's drafts in it: 1.1 MB of the 1.4 MB.

The difficulty was not the compression. **Every installed desktop and Android app sits behind a proxy
that cannot take it**: `LocalOrigin` forwards the window's `Accept-Encoding`, Node's `fetch` decodes
the answer, and builds up to 1.0.21 / 1.0.1 then copied `Content-Encoding` onto the decoded body. The
window's network stack tries to inflate plain JSON and fails every request — shown in the offline
harness as every plugin refusing to load with `ERR_CONTENT_DECODING_FAILED`. The main process is only
updated by an installer ([0101](0101-installers-and-updates-come-from-the-instance.md)), so the server must go on serving those apps exactly what it
served them.

## Options

1. **Compress at the ingress for everyone.** One line of configuration, and it breaks every installed
   app on the day it is deployed.
2. **Compress only for clients that send a new header.** Safe, and gives browsers nothing: a browser's
   own `fetch` cannot add a header to a navigation or an `<img>`.
3. **An allowlist by agent, plus an opt-in header.** Taken.

## Decision

Option 3, in `packages/server/src/http/transport.ts`, applied to every answer the API gives:

- **Who is compressed.** A request carrying `x-note-accept-encoding: 1` (`acceptsEncodingHeader` in
  `@note/protocol`) is from a client that decodes before forwarding, and is treated like a browser. A
  user agent starting `Mozilla/` that is neither Electron (`Electron/`) nor the Android WebView
  (`; wv)`, `NoteAndroid/`) is a browser. Everything else — `node`, `curl`, the plugin services, an old
  app's background fetches — is sent exactly what it was sent before.
- **Entity tags first.** Every `GET` answered in full carries a weak `ETag` over its body and
  `private, no-cache` when the route set nothing; `If-None-Match` is answered `304`. Blob content uses
  its digest, checked after the guard, so a 304 is still a permitted read. **Not for an installed
  app's window unless its proxy opted in** (`behindAppProxy`): the old proxy fills its copy only from a
  `200` and forwards the window's own validator, so a 304 about something the copy no longer holds
  would never be refilled.
- **Then compression**, brotli where accepted and gzip otherwise, above 1 KB. Content-hashed plugin
  assets are compressed hard once and cached by their bytes.
- **The socket negotiates `permessage-deflate`.** Both ends do it or neither does, so there is no agent
  question: browsers offer it, and so does `ws`, which the apps connect with.
- **nginx gzips the shell's assets**, with the same agents excluded by `gzip_disable`
  (`infra/docker/nginx-client.conf`).

**The core, from 1.0.22 on** (`packages/desktop/src/origin.ts`), drops `Content-Encoding` from
anything it forwards, asks for `br, gzip` with the opt-in header, keeps each stored answer's entity
tag, and asks "has this changed?" with it — answering the window whole from the copy on a 304. The held
answer is read before the question goes up, so a 304 always has something to answer with. The window's
own `If-None-Match` never goes up where there is a store.

**`GET /api/containers/:id/children` takes `type`**, so a caller wanting three drafts out of a long
level is not sent the level.

### Inbound cost

Compression made a frame's inflated size cheap to send, so the server measures a text frame before
parsing it and closes a socket that sends garbage before its hello ([0138](0138-container-operations-are-frames-on-the-socket.md); security review 2026-12-14, H1).

## Consequences

- A browser tab, same stack, same room, before and after: signing in 20.2 MB → 8.4 MB; first open of
  the room 1,398 KB → 108 KB; a reload in it 1,476 KB → 117 KB; switching back to it 1,154 KB → 14 KB.
- Installed apps get the socket's compression and the `type` filter at once, and the rest only with the
  1.0.22 core. That is the price of not breaking them, paid once.
- **The body is still made for every request that ends in a 304**: this saves the wire, not the
  database.
- The desktop's check of its launch reads on every connection is four 304s when nothing moved
  ([0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)).
- **A proxy that decodes and forwards is exactly the shape that broke here.** Anything new that sits
  between a window and this server and uses `fetch` must drop `Content-Encoding` and send the opt-in
  header, or send neither.

## History

- 2026-12-15 — Inbound text frames bounded before parsing (security review 2026-12-14, H1).
