# 0220 — The launch reads are asked once too, and a window is let in without queueing

- **Status:** superseded by [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-26
- **Closes:** the exception in [0219](0219-a-read-is-answered-once-and-changes-are-pushed.md) ("The
  exception: the launch reads")
- **Supersedes:** [0174](0174-the-window-opens-on-the-shell-this-machine-has.md) for the plugin
  registry, the container types, the saved workspaces and the shares, which it answered copy-first and
  asked again behind
- **Amends:** [0175](0175-the-window-is-let-in-on-the-session-this-machine-remembers.md) — the early
  session no longer waits for a refresh in flight

## Context

ADR 0219 left four reads asking twice: the plugin registry, the container types, the saved
workspaces and the shares. The desktop answered each from its response cache, and the shell then asked
the server again, because nothing pushed a change to the copy. It was asked to make them "pushed, like
the rest".

Two of them had a push already, which only the shell listened to: `pluginChanged` for the registry,
and with it the container types, and `containerChanged` with `aclChanged` for the shares. The saved
workspaces had none. A workspace saved on the laptop reached a running phone only at its next launch.
It got there because of the second read. Per-user plugin settings, which are part of the registry's
answer, had none either.

The same reload showed where the rest of a warm launch's requests went. Measured through the
e2e-offline harness with the proxy in front of the API counting what actually left the machine:

| Warm reload, plugin copy complete | before | after |
| --------------------------------- | ------ | ----- |
| requests to the server            | 12–13  | 6–8   |
| plugin files among them           | 0      | 0     |
| launch reads among them           | 5      | 0     |

**The plugins' code was already coming from the copy.** ADR 0105 fetches every file of every plugin
once. ADR 0131 fingerprints each bundle and ADR 0152 recognises a content hash. Together they mean a
warm launch fetches no plugin files at all, and a rebuilt plugin costs its own files and nothing else.
The question "is there a new version?" is the registry version on the socket's welcome, which costs
no request. That is recorded here so the next person does not rebuild it: a measurement taken while
the dev stack is rebuilding plugins, or before the first copy has finished, shows hundreds of plugin
files and is not a fault.

The reload also showed a blank window of about 5 s, measured on a network that hangs rather than
refuses. The early session (ADR 0175) sat in the same queue as the real refreshes. Real refreshes are
serialised because rotation revokes a token presented twice, but the early answer presents no cookie
and rotates nothing. A reload while the last refresh was stuck waited for it to time out.

## Decision

**A launch read is a read like the others: asked once, answered by whoever holds it, and re-asked
only when a push says it moved.** `@note/protocol`'s `launchReads` names the four paths, because the
shell, the copy and the gateway must agree on them to the byte.

1. **The server says what nothing else said.** `notify/readChanged { read }`, addressed to one
   person through `NotifyHub`, crosses instances on the bus. It is sent for a saved-workspace write
   (create, update, delete, reorder) and for this person's own plugin settings. It is coalesced
   per person and read, 1 s trailing, because a workspace is written on a debounce while a splitter
   is dragged. `pluginChanged` and `aclChanged` still speak for the other two.

2. **The copy answers them whole** (`origin.ts`), exactly as ADR 0219 answers container reads: for
   this session, without the header, from what was stored under the exact path. A path with a query
   (`/api/container-types?parentType=…`) is a different question and goes to the server. An older
   shell that still sends `x-note-copy-first` is answered as ADR 0174 describes.

3. **The gateway keeps them level** (`sync/gateway.ts`, `LocalOrigin.refreshLaunchRead`):
   - **On every welcome** it asks all four as "has this changed?". Nothing else would reveal a change
     made while this machine was away, and on an ordinary connection that is four `304`s. A read that
     moved is said to the windows as `readChanged`.
   - **A pushed frame that names one** (`pluginChanged`, `aclChanged`, `readChanged`) is passed on
     only once that read is refreshed in the copy and the batches ahead of it are applied. This is
     ADR 0219's order for rows, applied to these four. It is outside the batch chain, so the rows
     behind do not wait for a round trip.

4. **The shell asks once** and re-reads on the push, and on a *re*connect of its own socket. A
   browser tab's socket is the one that drops. A desktop window's never does, and its app checks for
   it (point 3). A first connection no longer re-asks what the window asked a second earlier. That
   repeat was the container types' extra read on every launch. `lib/copy-first.ts` and
   `answeredFromCopy` are gone, because nothing asks that way any more.

5. **The early session does not queue.** `LocalOrigin.proxy` answers it before the one-refresh-at-a-
   time queue. The real refresh behind it still queues, as rotation requires.

## Consequences

- A warm launch asks the server nothing it needs to draw the window. What is left is not a launch
  read: `health` (the probe), `auth/refresh` (the real session, behind the early one), the agent's
  model list, a search the chat rail makes, and RocketChat's `rpc` calls.
- **A change the platform does not announce stays unseen until the next connection.** The known
  writers are covered. A new kind of write to one of these four must announce itself, as ADR 0219
  already says of every write.
- A workspace saved on one device appears in the rail of every other one about a second later, and
  in a desktop app's copy, so it is there offline. It used to wait for a relaunch. Deleting one is
  still seen at the next launch: `adopt` only adds and updates, because a window's own unsaved
  workspaces are in the same map and a re-read cannot tell them apart.
- The window that made a workspace write hears its own `readChanged` too and re-reads once. In a
  browser that is one extra `GET` per burst of writes, which is why the push is coalesced.
- The server and shell halves arrive with the next deploy. The desktop half, which covers answering
  from the copy, the catch-up and refresh-before-forward, reaches installed apps only with a desktop
  release (ADR 0101). Until then a new shell on an old app asks once without the header, and the old
  origin sends that to the server. The answer is correct but not early, as in ADR 0219.
