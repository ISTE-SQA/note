# 0188 — The copy must not hold the main process

- **Status:** superseded by [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), which absorbed it on 2026-09-26; before that accepted — the fixes under Context are done; parts 1 and 2 of the decision are a plan
- **Date:** 2026-09-16
- **Follows:** [ADR 0137](0137-containers-are-pushed.md), [ADR 0145](0145-a-first-copy-is-a-pipeline.md),
  [ADR 0182](0182-the-local-database-lives-on-a-sealed-disk.md)

## Context

A report from the Windows app, in two parts: the first copy "ran into a timeout several times" and
the frontend "lags horrendously" while it runs; launching takes more than fifteen seconds, sits in
"connecting", then "starting…" with heavy disk use, and sometimes falls back into "reconnecting" and
stays there while a reload goes through.

All of it happens in the Electron **main process**, which is one event loop doing four jobs: the
loopback origin every window request goes through, the IPC the shell waits on, the sync socket and its
timers, and the local copy — `node:sqlite`, Loro and PGlite on `SealedFilesystem`, all synchronous.

Measured on this machine with the real `LocalDatabase` and `Projection` (20,000 containers):

| what                                                     | before                                   | after          |
| -------------------------------------------------------- | ---------------------------------------- | -------------- |
| longest main-process stall, applying 20,000 pushed rows  | 579 ms (the whole apply)                 | 41 ms          |
| longest stall, projecting them the way the walk does     | 1.6 s (the whole flush)                  | 103 ms         |
| written re-applying 20,000 _unchanged_ rows, push / walk | 19.4 / 88.7 MB                           | 6.7 / 8.7 MB   |
| written re-marking 20,000 listed levels                  | 39.2 MB                                  | 0 MB           |
| next open after a kill, after five busy rounds           | 2.1 s stall, 427 MB read, 405 MB datadir | 0.29 s, 212 MB |

The causes, each now fixed:

- **PGlite never yields.** A query resolves an already-settled promise, so a loop over statements is
  one run of microtasks and no I/O is served until it ends. `LocalDatabase` now gives the loop a turn
  (`setImmediate`) before every statement.
- **Unconditional upserts** wrote a new tuple, every index entry and a recomputed `tsvector` for rows
  that had not changed. Every upsert is conditional on `is distinct from` now.
- **PGlite has no checkpointer.** `checkpoint_timeout` and `max_wal_size` are never acted on, so the WAL
  grew for the life of the process and was replayed in full by the next launch after an unclean exit —
  and the quit only holds five seconds for a clean one. `LocalDatabase` checkpoints 30 s after a write.
- **The gateway abandoned working handshakes.** `serverAnswered` replaced any attempt older than two
  seconds, and HTTP answers never stop, so a handshake slower than that (a VPN, a busy server, this
  process busy) never finished. Its deadlines also judged the server by silence the process imposed on
  itself. Fixed, with tests that fail with the faults put back.
- **The walk's requests had the window's deadline** — ten seconds for the whole body, two once
  impatient — on the heaviest reads the platform serves, and one timeout failed the pass. Sixty seconds
  to first byte, thirty of body silence, and three retries before standing down.

## Decision, still to do

Yielding bounds a stall at the longest single statement. It does not stop the copy's CPU from competing
with the origin for the same thread, and a single slow statement (a GIN update of a 200-row batch on a
slow disk, a crash recovery) is still a stall the window feels. Two further steps:

### 1. The copy moves into a `utilityProcess`

`LocalStore`, `LocalDatabase`, `Projection`, `ContainerModel`, `LocalSearch`, `LocalDocuments`,
`Backfill`, `BlobCopy` and the gateway's `containers.apply` run in an Electron `utilityProcess` (a Node
child with a `MessagePort`), and the main process keeps the origin, the windows, the session and the
socket. The seam already exists as interfaces: `LocalOrigin.attachCopy` takes `store`, `projection`,
`model`, `search`, `containers` and `outbox` by shape, so each becomes a proxy whose methods post a
message and await the answer.

What has to be decided when doing it:

- **Synchronous calls.** `LocalStore.get/put/meta`, `documents.has/since/version` and `origin.held` are
  synchronous today and called from hot paths (the proxy answering a request, the gateway answering a
  subscribe). Each caller becomes async; the origin's request path is already async, the gateway's
  `subscribe` answer is not and needs reordering.
- **The documents.** A window's CRDT frames are applied in the gateway (`applyLocal`) before they are
  forwarded, which is the durability claim of ADR 0042. That write moves across the port, so the order
  "applied, then sent" must become "acknowledged by the utility process, then sent".
- **The key.** The `Sealer` is created from `safeStorage`, which exists only in the main process. The
  raw key is sent over the port once at start-up; the child never touches the keyring.
- **Crash and restart.** A utility process that dies is restarted and the origin answers 503 from the
  copy meanwhile, which is the state it already has before the copy opens.
- **What stays measurable.** The measurement script behind the table above (a stall sampler on a 5 ms
  timer and `/proc/self/io` deltas) is the acceptance test: the main loop's longest stall during a
  20,000-row first copy should be under 20 ms.

### 2. One first copy, not two

On a machine that holds nothing, the push (`containersSince 0`, ADR 0137) and the walk's
`copyEverything` (ADR 0136) both page the whole readable set at the same time, the first over the
socket and the second over HTTP, and both write every row. The walk exists for what the push does not
carry — the §5 text projections and the blob listings — and the files arrive over the socket already
(ADR 0140). So the walk's first copy should take **its rows from the push**: wait for the push's
`complete`, then fetch bodies for the ids the push delivered, and record its own watermark as the
push's first one. That halves the rows written during a first copy and removes the largest HTTP read
from the path a timeout can end.

## Consequences

- The shell should no longer lag while a copy runs on a fast disk; on a slow one it lags by at most the
  longest statement until part 1 is done.
- An installed app sees none of this until a desktop release (ADR 0101).
- If a report of a slow launch comes back, the log now says which step: `the app is ready; starting`,
  `opened the local copy` (`ms`), `the route to the server is decided`, `the local origin is serving`,
  `the window has painted`, `the local database is up` (`ms`), `connected to the server`
  (`handshakeMs`), each with `sinceLaunchMs`.
