# 0219 — A read is answered once, by whoever holds the data, and every change is pushed

- **Status:** superseded by [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-26
- **Supersedes:** [0172](0172-a-desktop-window-draws-the-tree-from-its-copy-first.md) and
  [0173](0173-a-plugin-view-may-be-drawn-twice.md) for container reads — the tree, `get`/`many`,
  `children`, `content`/`contents`
- **Keeps:** [0174](0174-the-window-opens-on-the-shell-this-machine-has.md) for the launch reads
  (below), [0137](0137-containers-are-pushed.md), [0148](0148-the-row-arrives-before-the-nudge.md)

## Context

A desktop window asked every container read twice. The local origin answered from the copy first
(`x-note-copy-first`), the shell drew that, and then asked the server the same question and replaced
what it drew if the answers differed. Opening a RocketChat server and a room was 12 distinct reads and
25 requests; mail, the wiki and every plugin passing `onUpdate` paid the same. It was asked why: "there
should just be the regular requests which do offline stuff when it is there, and then … the server
would push this automatically".

The second read existed because the copy could not prove it was current, and it could not because
**the push did not cover everything a view shows**:

- Rows were pushed live (0137). A **document's content was not**: a write reached only the sockets
  subscribed to that document, and the change feed named it only on a catch-up. A view drawing the
  _text_ of containers it had not opened — a room's message bodies, a thread's draft previews, a chat
  transcript's pages — had no event to re-read on. RocketChat polled every two seconds for half a
  minute after each message in case its body had landed (`lib/bodies.ts`).
- The gateway forwarded a pushed frame to the windows **before** the copy applied it — correct only
  while the copy answered nothing but offline reads.

## Decision

**One read per question, answered by whoever holds the data; every change pushed; a view re-reads
only when a push touches what it shows.** In a browser, "whoever holds the data" is the server. In
the desktop and Android app it is the copy, when it can answer in full, and the server otherwise.

1. **The server announces a settled content document** (`ContainerPush.announceDocument`). On the
   document's settle — 400 ms after its last update, once per burst, on the instance that accepted it
   — each reader who may see the container is sent a live `sync/containers` frame with their row and
   `documents: [{ containerId, kind: "content" }]`. Another instance's settle crosses the bus
   (`document.settled`). A service's write and somebody typing are the same event; typing costs one
   frame per pause. Installed desktop apps already adopt a document a frame names.

2. **The desktop copy answers whole reads while connected** (`origin.ts`). Roots (holding this
   account's own root), a container, a **listed** level, a batch holding **every** id, and the text of
   **every** document asked about are answered from the copy with no second read and no network. What
   the copy cannot answer whole goes to the server, and is written down as before. A whole answer is
   marked `x-note-offline` exactly when the origin believes the server is unreachable, because the
   shell reads every response as a report on that. A shell that still sends `x-note-copy-first` is
   answered as 0172 describes, so an old shell in a new app keeps working.

   Two conditions keep that honest. **Only this copy's own session is answered** — a bearer naming
   the signed-in account and not yet expired, or the token this app invented offline; anything else
   is the server's, so a revoked or foreign credential still meets its 401 (`carriesThisSession`).
   And **an answer given while the sync socket is down sends one probe behind it**, at most every five
   seconds (`keepTheCopyLevel`): every read reaching the server used to be what cut the socket's
   reconnect backoff short, and the copy answers those reads now.

   **The server finishes a catch-up it had to cut short** (`ContainerPush.followUpOnTheTail`). The
   feed stops below revisions younger than `CHANGE_SETTLE_SECONDS`, so a catch-up ends `complete`
   without what changed in the minute before the app connected, and that used to wait for the next
   connection. Once the window has passed, the connection is caught up again from where it stopped —
   once, because everything newer is pushed live. `e2e-offline` found this: a folder made just before
   the window connected was missing from a level the copy now answered whole.

3. **A window hears of a change only once the copy has it** (`sync/gateway.ts`). Pushed batches and
   `containerChanged` nudges are forwarded after the batch ahead of them is applied. A frame's
   `documents` are not forwarded; the gateway says them itself, batched 150 ms, when this machine's
   copy of a content document changes — from upstream, a walk's snapshot, or another window.

4. **The shell asks once** (`state/containers.ts`, `state/plugins.ts`). `refreshLevel`,
   `refreshRoots`, `refreshRows` and the plugin API's `onUpdate` are gone. The same question asked
   twice at the same moment is one request (`lib/shared-read.ts`) — what the rail and the
   conversation used to spend listing the same folders as a chat server opened. Nothing is kept once
   it has been answered.

5. **Content changes reach plugins as `onChanged` with `change: "content"`**, from the frame's
   `documents`, live or caught up (`contentNudges`). Views that draw text re-read it then (the
   RocketChat transcript and single message, the chat plugin's message pages, mail draft previews);
   views drawn from rows ignore it. RocketChat's settle-window polling is gone; a timer is left only
   for a read that **failed**.

### The exception: the launch reads

The plugin registry, the container types, the saved workspaces and the shares are still asked
copy-first and again behind (0174). The desktop answers them from its response cache, and nothing
pushes a change to them, so the second read is still the only way a window learns of one. Making them
pushed is the same move as this ADR, for a handful of reads made once per launch.

## Consequences

- A connected desktop window opens what its copy holds with **no network round trip**, and asks the
  server nothing it will not use. The server sees each read at most once.
- **Correctness now rests on the push.** A write the platform does not announce is a view that stays
  behind until something else moves it. The two known gaps were documents (closed here) and the order
  in the gateway (closed here); a new kind of write must announce itself.
- **The copy is as fresh as its catch-up.** Between a launch and the push's catch-up a window can show
  what the copy held; the catch-up's rows and documents then arrive as changes and views re-read.
- One more frame per settled document, to every reader who may see it, with one permission check per
  reader — the same cost a row change already has.
- `onUpdate` is removed from the plugin API. A plugin built against it and not rebuilt keeps working:
  the option is ignored and it is answered once.
- An installed desktop app keeps the old behaviour for its own half until a desktop release
  (ADR 0101): an old main process with a new shell forwards header-less reads to the server while
  connected, which is correct, only not early.
