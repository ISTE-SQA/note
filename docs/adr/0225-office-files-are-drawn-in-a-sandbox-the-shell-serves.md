# 0225 — Office files are drawn in a sandbox the shell serves

- **Status:** accepted
- **Date:** 2026-10-07
- **Related:** [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md), [0027](0027-a-mail-is-a-conversation-owned-by-the-account.md)

## Context

A file container showed an image or a PDF and, for everything else, a card with a download. Word
documents, presentations and workbooks are what people most often attach to each other, and the
request was to preview them as a PDF is previewed, with `@silurus/ooxml`: a Rust/WebAssembly parser
and a canvas renderer for `.docx`, `.pptx` and `.xlsx`.

The library is young (first release 2026-04-20, 153 versions since, the pinned 0.88.0 on
2026-09-21), has one maintainer and releases almost daily, and it would be fed files from anywhere —
a mail attachment from a stranger is a file container. So it was reviewed before it was used, and
the request was that it run behind an isolation layer, as a mail's HTML does.

**The review (2026-10-07), of the source and of the published 0.88.0 tarball.** Nothing fishy: no
dependencies and no install scripts in any version; every release since 0.3.0 published by the
repository's own workflow with npm provenance, and 0.88.0's tarball hash equal to the attested one
and to the lockfile's integrity; no telemetry, no `eval` or `new Function`, no storage, no message
listeners on the window. Its only network feature is Google Fonts, opt-in and off. It never fetches
a document's external relationships, draws to canvas only, puts document text into the DOM only
through `textContent`, and has no `unsafe` Rust. Zip inflation is counted against real output and
XML has no DTDs. The real risks for untrusted files are memory and CPU exhaustion, untrusted font
and image bytes reaching the browser's own decoders, and the plain fact that it is a lot of new code.

**The constraint.** The library always parses in a Web Worker built from a `blob:` URL. The shell's
policy refuses `blob:` workers on purpose (`packages/client/csp.ts`), and a `srcdoc` frame — what the
mail view uses — inherits the shell's policy, so the library cannot run in one.

## Decision

**The shell serves one page for this, `/sandbox/frame.html`, and plugins draw untrusted formats in
it.**

- The frame is `sandbox="allow-scripts"` and nothing else, so the page has an **opaque origin**: no
  cookie, no storage, no reach into the shell's DOM, and every request it makes is cross-origin.
- The page carries **its own policy**, which is the second wall: `default-src 'none'`, scripts from
  `'self'` only, `worker-src blob:` (the one thing the shell refuses that the library needs), and
  `connect-src blob: data:` — no host at all, the shell's API included. Measured in Chromium: the
  page and its worker can compile WebAssembly and can fetch nothing.
- Its only script is the shell's loader (`public/sandbox/frame.js`), which takes one message from
  the framing page: a script under `/api/plugins/` to run, and a `MessagePort`. Everything after is
  between that script and the component, over the port.
- The file plugin builds one classic script per format (`src/office/*.ts`, Vite `?worker&url`) — a
  page with no origin loads a module from the shell's only through CORS, and a classic script needs
  none. The parsers' WebAssembly is read by the component beside its own bundle and handed over,
  because nothing in the frame can fetch it; the library takes it as a `data:` URL.
- What the frame can say back is `booted`, `shown` or `failed` with a sentence, which is drawn as
  text. The renderer's error messages are not passed on, because they can quote the file.
- The renderer is opened **without hyperlinks**, without Google Fonts, without media playback, and
  with tighter archive limits than its own (64 MiB an entry, 128 MiB inflated).
- The same **safe/unsafe gate** as a PDF: a file nobody has vouched for waits to be asked. Only in a
  pane of its own; an embed or an attachment card keeps the download card.

What changed outside the plugin to allow a page of the shell's to be framed:

- The shell's policy: `frame-src 'none'` became `frame-src 'self'`. Plugin code already runs on
  this origin, so being able to frame it gives a plugin nothing, and the platform's own answers are
  not pages (the asset proxy refuses HTML; a blob carries `sandbox; default-src 'none'`).
- `frame-ancestors 'self'` for `/sandbox/` only, where `'none'` was sent for everything: the
  production nginx image (`infra/docker/nginx-client.conf`) and the desktop and Android apps' local
  server (`packages/desktop/src/shell-source.ts`). The Vite dev server's policy header skips the path.

## Consequences

- **Keys are not forwarded out of the frame.** The mail frame can hand the shell's shortcuts back
  because it reads `isTrusted` off the real event in a document the page can see into. A sandboxed
  frame cannot be seen into, so its word for what was pressed is worth nothing, and letting it type
  the shell's shortcuts is the hole forwarding was careful not to open. With focus in the document,
  Ctrl+F and the rest go to the document.
- **The installed desktop and Android apps need a new build** for the sandbox: their local server
  sends `frame-ancestors 'none'` for every path until `shell-source.ts` ships. Until then the frame
  never speaks, and after twenty seconds the view says the preview cannot start in this version of
  the app, with the download beside it.
- **A frame can still navigate itself.** `sandbox` without `allow-top-navigation` keeps it from
  moving the shell, but nothing stops it leaving for another address with data in the URL. What it
  holds is the one file it was handed to draw, so a renderer turned by a hostile file can send that
  file's author their own file, and nothing else.
- **The sandbox shares the tab's process** in most browsers, so the archive limits are what stands
  between a zip bomb and a frozen window, not the frame.
- Each format's bundle is about two megabytes plus its parser, loaded only when a file of that kind
  is opened.
- The library is pinned to exactly 0.88.0. Its release rate means "latest" moves daily; an upgrade
  is a fresh look at what changed, not a lockfile refresh.
- The library zooms on Ctrl+wheel only, so a touch pinch is ours (`office/pinch.ts`, slides and
  pages): one `setScale` per frame about the point between the fingers, which the library then
  redraws sharp. It reaches that point through one private field, `_pendingZoomAnchor`, and
  `test/office-pinch.test.ts` is what fails the upgrade that drops it.

## History

- 2026-10-07: accepted.
- 2026-10-08: a touch pinch zooms slides and pages; the dark desk is the shell's `--background`.
