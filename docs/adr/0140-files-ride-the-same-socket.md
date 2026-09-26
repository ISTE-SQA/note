# 0140 — Files ride the same socket as the rows

- **Status:** superseded by [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-08
- **Follows:** [ADR 0041](0041-the-local-copy.md), [ADR 0137](0137-containers-are-pushed.md)

## Context

ADR 0137 moved containers onto the socket. It did not move their **contents**, and nothing said so
out loud: a container's blobs stayed where the desktop walk had always fetched them, on HTTP, one
`GET /api/blobs/:id/content` per file, paced against the server's rate limit.

That was invisible for as long as both halves were slow. It stopped being invisible the moment the
push was fast. The rows of a whole workspace now arrive in about a minute; the files behind them
arrive over the following hours, if the walk runs at all. In between, the app holds **every container
and none of their pictures** — which is not a copy that is partly finished, it is a copy that is
confidently wrong. Every folder opens, every document loads, and every image inside them is a 503.

Reported as: _"all containers were downloaded correctly, but not the blob storage files needed for
them to work (images etc.), resulting in 503 errors in the UI in offline mode."_

Two smaller things were wrong underneath it, and both are the same shape as the bug ADR 0137 fixed:

- **Nothing ever said a container's files had changed.** `blob_reference` carries no revision and the
  container row is not written when a reference is added or removed, so attaching a file to a
  container was a change no feed reported. Every other client kept the listing it had until something
  unrelated happened to that container. Harmless while a listing was fetched on demand; fatal once it
  is pushed, because a push only fires for a row that moved.
- **The batched listing route pays a permission walk per container.** Right for a caller making HTTP
  requests over a network, and wrong for one already inside the process: a page of a thousand
  containers is a thousand ACL walks to answer a question that is one walk and one query.

## Decision

**The files come down the same socket as the rows, in the same catch-up, paced by the same
acknowledgement.**

A peer that keeps an offline copy adds one field to the frame it already sends:

```
client → sync/containersSince { since, blobs: true }
```

and gets, interleaved with the `containers` frames it already gets:

```
server → sync/blobs      { items: [{ containerId, blobs: [...] }] }       — a page at a time
client → sync/blobFetch  { items: [{ blobId, containerId }] }             — up to 8 at a time
server → binary frame    { type: "blob", blobId, containerId, contentType, last }
server → sync/blobMissing{ blobId, containerId }                          — when it cannot
```

Four things about that shape are load-bearing.

**Listings are pushed; bytes are asked for.** A listing is small and the server already knows which
containers it just sent. Bytes are neither: a blob is content-addressed and shared, so the same
object is listed under every container that references it — a mail thread's signature image is one
object listed forty times — and the receiver is usually holding most of what it is being told about.
Only the receiver knows which. Pushing every byte of every listing would send a workspace's worth of
files to a machine that wanted a dozen of them.

**The bytes are a binary frame**, for the reason a CRDT update is one: base64 inside JSON adds a
third to the size of every image on the instance.

**Chunked, and nothing is written until `last`.** Frames are 256 KiB — the ceiling is not the socket's
8 MiB `maxPayload` but the fact that a frame sits in the send buffer ahead of whatever the person
using the app is typing. A file is reassembled in memory and stored in one go, so a connection that
drops half way leaves no partial file behind; the next connection sees the same listing, sees the same
gap, and asks again. There is no resume, and there does not need to be one: the unit is a file, and
files big enough for that to matter are the ones neither end will accept (64 MiB, the same ceiling
above which the local store already declines to keep a response).

**A connection sweeps what the last one did not finish.** The queue of wanted files lives in memory
and dies with the process, and the read path is asked for once per connection and answers with what
has _changed_ — so the listings of a container copied yesterday are not sent again, and a file that
never arrived would go unmentioned for ever. On every welcome the copy therefore walks
`container_blob`, which is the listings it already has on disk, and asks for whatever it holds no
bytes for. On a complete copy that reads a column and asks for nothing.

**Attaching a file bumps the container's `rev`.** One `update container` inside the transaction that
writes the reference, which the `container_rev` trigger turns into a revision and a timestamp — so a
file appearing is a change the feed reports, the push sends, and the listing rides along with. The
container's modification time therefore moves when somebody attaches a file to it, which is the
honest answer: a mail with an attachment added is not the mail it was.

Everything goes through the guard that was already there. `listForContainers` filters by
`AclService.filterReadable`, which is `requireActor(actor, id, "view")` for a page instead of for one
id; `openContent` is the same method `GET /api/blobs/:id/content` calls, with the same actor, so a
fetch frame cannot reach bytes the HTTP route would refuse — including the rule that a blob is
reachable only _through_ a container that references it, which is what stops "I know a blob id" from
being a way to read somebody else's file.

## Consequences

- **The file push is "Everything" only.** "Nothing" keeps no copy; "What you have opened" is a
  _bounded_ copy that drops the oldest when it fills, so pushing every file on the instance into it
  would evict the things somebody looked at in favour of things nobody has. Turning "Everything" on
  mid-connection re-asks, because the read path is otherwise a once-per-connection frame.
- **A copy is finished when the socket says it is.** The rows and the files arrive on one connection,
  in one order, bounded by one acknowledgement. The offline panel says so: `files` on the IPC answer
  is how many are still to come, and it is absent — not zero — in an installed app older than the
  field.
- **The HTTP walk keeps its blob fetching**, and is now the fallback rather than the path: it is what
  fills a copy against a server too old to push files, and its freshness check means it re-fetches
  nothing the socket already brought.
- **A browser tab is unaffected.** It never sets `blobs`, is never sent a listing, and fetches a file
  when it draws one, which is what an `<img>` on this origin already does well.
- **Uploading a file now announces a container change**, so the sidebar, the search index and every
  other reader learn about it the way they learn about a rename. That is a behaviour change beyond
  the offline copy, and it is the one that makes the copy correct.
- **What is deliberately not here:** ranges, resume, and any notion of a partial file. All three are
  the same trade — a file small enough to push is small enough to send again.
