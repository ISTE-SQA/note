# ADR 0173 — A plugin view may be drawn twice: the copy first, then the server

- Status: superseded by [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), which absorbed it on 2026-09-26; before that accepted; superseded for container reads by [ADR 0219](0219-a-read-is-answered-once-and-changes-are-pushed.md) (the copy answers whole reads with no second read behind them)
- Date: 2026-09-16
- Extends: [ADR 0172](0172-a-desktop-window-draws-the-tree-from-its-copy-first.md) past the sidebar
- Keeps: ADR 0135 (the copy answers container reads from rows), ADR 0059 (the batched reads)

## Context

ADR 0172 gave the sidebar its copy first and the server behind it, and said plainly what it could not
do: **plugin listings**. "A plugin gets one promise per call and has no way to be handed a second
answer." So on a connected desktop app everything a plugin draws still waited for the network.

What that costs is not marginal. Opening a RocketChat conversation is one `children` page of 200 per
200 messages — up to twelve, one after another, each waiting for the one before — and then one
`contents` for the bodies of the page being drawn. The rail above it is a walk of every section. None
of it talks to RocketChat (`Conversation.vue` says so at length); all of it is this platform's own
rows and documents, which on a desktop app are **on this disk**. On a slow connection that is twelve
round trips before the first message appears, for words the machine is holding. Reported as: opening
the chat takes ages.

## Decision

**A caller that can draw twice says so, and is then answered from the copy and corrected by the
server.**

- `ContainerApi.children`, `.content` and `.contents` take an `onUpdate` callback. Given one, the
  shell asks the local origin copy-first (ADR 0172's header) and hands back what this machine holds;
  it then asks the platform without the header and calls `onUpdate` **only if the two differ**.
  Without one, every one of them is the plain request it always was — a caller that cannot take a
  second answer must not be handed a first one that may be behind.
- The local origin offers `containerContent` and `containerContents` copy-first as well as the row
  reads. Those two are composed from this peer's own content documents (`answerBatched`), not from
  rows, and a transcript needs them as much as it needs the listing.
- `everyChild` passes `onUpdate` down to every page of its walk, so a whole listing comes off the
  disk. It can therefore fire more than once for one level; callers debounce it, as they already
  debounce the change nudge.

### The loop, and what stops it

A view's answer to "something changed" is to read again — RocketChat's conversation does exactly
that, debounced, on every nudge. If that re-read reached the copy again, a copy that is behind would
produce the same difference, the same `onUpdate` and the same re-read, for ever.

So `lib/copy-first.ts` remembers **which reads the server has answered**, for thirty seconds, and a
read asked again inside that window goes straight to the server. The re-read an update provokes is
therefore the server's, cannot differ from the server, and there is no second round. The window is
short on purpose: it exists to cover that re-read, not to be a cache, and a room opened again a
minute later paints from the disk like the first one did.

The memory is keyed by the **level**, not the page of it: a cursor is the last row of the page before
it, so the copy's second page and the server's second page are different questions whenever they
disagree about the first. Keyed per page, a walk would fall back into the copy from page two on.

### Where it is wired

- **RocketChat** — the rail (`ChatView`), and the conversation's messages, bodies, people and
  sections (`Conversation`). The transcript's bodies are **applied** rather than re-read: a body
  already held is one `wantedBodies` does not ask for again, so a reload would keep whatever the copy
  said. There is no change event for a service writing content, which is exactly why the text can be
  behind while the row carrying it is not.
- **The agent's chat** — the documents behind a transcript (`message-documents.ts`), applied the same
  way and for the same reason.
- **Directories** — the plugin's own view and the platform's listing for a structural container
  (`ContainerListing.vue`), both of which already reload on a nudge.
- **Mail** — the folder listing, which relists quietly.

## What this does not do

- **Nothing that is not a container read.** A plugin's RPC to its service, the agent's
  `/api/chats/:id`, a search: all still ask the server. RPC in particular is how a mirror is told to
  go and fetch, which is not a question a copy can answer.
- **It does not make the copy fresher.** What is drawn first is what the last catch-up left on this
  disk. Between the two answers a view can show a message since edited, or miss one just sent —
  which is the same window ADR 0172 opened for the tree, now over a conversation.
- A browser is unchanged: no header comes back, so every read is the server's and `onUpdate` never
  fires. So is an installed desktop app whose main process predates the two body routes.

## Consequences

- A connected desktop window opens a chat, a mailbox or a folder at the speed of its disk, whatever
  the connection, and the platform's version arrives behind it.
- Every read the copy answers is made twice, once of the disk and once of the platform. The server
  sees the same requests as before.
- The origin half ships with a desktop installer; the shell and plugin halves with the next deploy.
