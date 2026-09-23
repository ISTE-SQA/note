# 0216 — What the wire carries is compressed, and sent once

- **Status:** accepted
- **Date:** 2026-09-23

## Context

"Note consumes way too much internet": a RocketChat room that is already on the machine cost
megabytes to open again. Measured on the development stack with a room of 1,500 messages and 86
people, in a browser tab: signing in moved 20.2 MB, the first open of the room 1.4 MB, and every
switch back to it 1.15 MB.

Three things were true at once, and each multiplied the others:

- **Nothing on the wire was compressed.** The API is JSON, the socket carries JSON and Loro exports,
  and the plugins' code is JavaScript; all of it went out as it was made. `@note/compression` was
  only ever used for storage at rest (ADR 0181).
- **Nothing carried a validator.** A re-read of an unchanged answer was the whole answer again. The
  shell asks for the plugin registry and the container types two or three times per load; a rail of
  rooms is re-listed on every nudge; the desktop app's copy-first read (ADR 0173) is always followed
  by the same read against the server, so the copy saved the wait and never a byte.
- **Some reads asked for far more than they used.** Opening a room listed its entire transcript to
  find the composer's drafts in it: 1.1 MB of the 1.4 MB.

The difficulty was not the compression. It was that **every installed desktop and Android app sits
behind a proxy that cannot take it**: `LocalOrigin` forwards the window's `Accept-Encoding`, Node's
`fetch` decodes the answer, and builds up to 1.0.21 / 1.0.1 then copied `Content-Encoding` onto the
decoded body. The window's network stack tries to inflate plain JSON and fails every request — shown
live in the offline harness: every plugin refused to load with `ERR_CONTENT_DECODING_FAILED`. The
main process is only updated by an installer (ADR 0101), so the server must go on serving those apps
exactly what they were served.

## Options

1. **Compress at the ingress for everyone.** One line of configuration, and it breaks every installed
   app on the day it is deployed.
2. **Compress only for clients that ask with a new header.** Safe, and gives browsers nothing until a
   shell change sends the header — which the browser's own `fetch` cannot add to a navigation or an
   `<img>`.
3. **An allowlist by agent, plus an opt-in header.** A browser is recognised by its user agent; the two
   app windows are recognised by theirs (`Electron/`, the WebView's `; wv)`, `NoteAndroid/`) and
   excluded; everything that is not a browser (`node`, the plugin services, an old app's own
   background fetches) is excluded too. A core that decodes before forwarding says so with
   `x-note-accept-encoding: 1` and is treated like a browser.

## Decision

Option 3, in `packages/server/src/http/transport.ts`, applied to every answer the API gives:

- **Entity tags first.** Every `GET` answered in full carries a weak `ETag` over its body and
  `private, no-cache` when the route set nothing; `If-None-Match` is answered `304`. Blob content uses
  its digest, checked after the guard, so a 304 is still a permitted read. Not for an installed app's
  window unless its proxy opted in: the old proxy fills its copy only from a `200` and forwards the
  window's own validator, so a 304 about something the copy no longer holds would never be refilled.
- **Then compression**, brotli where it is accepted and gzip otherwise, above a kilobyte, for the
  agents above. Content-hashed plugin assets are compressed hard once and cached by their bytes.
- **The socket negotiates `permessage-deflate`.** Both ends do it or neither does, so there is no
  agent question: browsers offer it, and so does `ws`, which is what the apps connect with.
- **nginx gzips the shell's assets** with the same agents excluded by `gzip_disable`.

The core, from 1.0.22 on (`packages/desktop/src/origin.ts`), drops `Content-Encoding` from anything it
forwards, asks for `br, gzip` with the opt-in header, keeps each stored answer's entity tag, and asks
"has this changed?" with it — answering the window whole from the copy on a 304. The held answer is
read before the question goes up, so a 304 always has something to answer with. The window's own
`If-None-Match` never goes up where there is a store.

Separately, `GET /api/containers/:id/children` takes `type`, so a caller wanting three drafts out of a
long level is not sent the level.

## Consequences

- A browser tab, same stack, same room — before, then after this and the `type` filter: signing in
  20.2 MB → 8.4 MB; first open of the room 1398 KB → 108 KB; reload in it 1476 KB → 117 KB; switching
  back to it 1154 KB → 14 KB.
- Installed apps get the socket's compression and the `type` filter at once, and the rest only with the
  1.0.22 core. That is the price of not breaking them, and it is paid once.
- The body is still made for every request that ends in a 304: this saves the wire, not the database.
- A proxy that decodes and forwards is exactly the shape that broke here. Anything new that sits
  between a window and this server and uses `fetch` must drop `Content-Encoding` and send the opt-in
  header, or send neither.
