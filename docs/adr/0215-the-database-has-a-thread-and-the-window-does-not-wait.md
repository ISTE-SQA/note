# 0215 — The local database has a thread, and the window waits for neither it nor the VPN

- **Status:** superseded by [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), which absorbed it on 2026-09-26
- **Note (2026-10-15):** the built-in VPN this record mentions was removed; see [0048](0048-the-vpn-is-a-tunnel-for-this-app-not-for-this-machine.md).
- **Date:** 2026-09-23
- **Carries out part of:** [0188](0188-the-copy-must-not-hold-the-main-process.md) (its step 1 moved the
  whole copy into a `utilityProcess`; this moves the one part that measured worst, and nothing else)
- **Changes:** [0182](0182-the-local-database-lives-on-a-sealed-disk.md) (where PGlite runs),
  [0048](0048-a-tunnel-for-this-app-only.md) (the launch no longer waits for the tunnel)

## Context

A log from a Windows laptop, where the app "starts really slow". Six launches, three of them slow:

| launch | database open | window painted | before it                          |
| ------ | ------------- | -------------- | ---------------------------------- |
| 12:50  | 8.8 s         | 13.1 s         | no clean quit                      |
| 13:07  | 0.56 s        | **19.6 s**     | clean quit; no network at all      |
| 14:56  | 7.5 s         | 8.6 s          | no clean quit                      |
| 01:12  | 10.2 s        | 12.7 s         | no clean quit, eight hours earlier |
| 01:12  | 0.99 s        | ~2 s           | the installer's restart            |
| 02:29  | 1.1 s         | 2.8 s          | clean quit                         |

Three separate faults are in it.

**The open held the main process.** Nothing was logged while the database opened, and when it finished
everything arrived at once: the shell check's timeout (so a server that had answered was marked
unreachable), the connection-cost event, the socket's handshake, and the window's first paint. PGlite
runs on the thread that constructs it, and that was the main process's — which in Electron is also the
thread that answers the window's IPC and serves it its shell. `core.ts` did not await the open, which
made no difference: work that occupies the thread is not made cheaper by nobody waiting for it.

Measured here on a 26,000-container copy (254 MB, 1,016 files): a clean open is 0.28 s; an open after
the process was killed mid-burst replays the log, **5 s** of CPU that read 971 MB. In process it kept
the loop 100% busy in 30 ms slices for all five seconds.

**Windows' shutdown never closed it.** Electron emits neither `before-quit` nor `will-quit` when
Windows ends the session, and Windows ends the process once `session-end` has been handled — which only
set a flag. So the teardown on `will-quit`, which closes the database, never ran at a shutdown. Every
slow launch in the log is the first after a night or an afternoon with no `quitting` line; every fast
one follows a clean quit.

**The window waited for the VPN.** `startCore` awaited the tunnel's first decision before the origin
started, so that the shell check would go through it. With no network, `auto` spent four seconds
asking whether the server answers directly, then failed to resolve the gateway, and the origin began
serving at 16.6 s — on the one launch where the copy was the only thing there was to show.

## Decision

1. **`LocalDatabase` runs the engine on a `worker_threads` thread** (`store/database.ts`,
   `database-worker.ts`). Its interface is unchanged; every call is a message. The key crosses as the
   `KeyObject` the `Sealer` already holds, so its bytes are never in a message. Errors keep their
   Postgres fields and cause (`database-wire.ts`); the engine's log lines are forwarded to the main
   log. The engine itself is the old `LocalDatabase`, renamed `DatabaseEngine`. The unit suites run it
   inline (`thread: false`, the default); `database-thread.test.ts` runs the thread, and the app always
   asks for it. A thread rather than 0188's `utilityProcess`: it needs no Electron API, so the Android
   app's Node runs it too, and the rest of the copy — synchronous and on hot paths — stays where it is.

2. **Windows' `session-end` closes the copy**, synchronously, and then **blocks** on `Atomics.wait`
   for up to three seconds until the database's thread says it has closed. That wait is only possible
   because the thread doing the closing is not the one waiting. On Linux and macOS, `powerMonitor`'s
   `shutdown` now starts a real quit rather than only setting the flag.

3. **The origin starts without waiting for the VPN.** The tunnel decides beside it; the shell check,
   which runs behind the window since ADR 0174, waits for that decision instead. The socket dials when
   a window offers a token, and a tunnel that comes up afterwards nudges it, as before.

4. **An open reads less.** The two statements that fill `shown_created_at`/`shown_updated_at` ran on
   every open. Nothing here ever vacuums, so the index they searched points at every dead row version
   the column ever had a null in, and "where it is null" rechecked 10.5 MB of heap to find nothing. They
   now run once, remembered in `meta`, and the one write that could leave a null (a body arriving
   before any listing) writes the dates itself. With it gone a clean open reads 1.6 MB of 254 MB, from
   about 80 files.

5. **What an open read, the next open warms in parallel** (`store/warm.ts`). Postgres reads one page at
   a time with synchronous calls, so its reads cannot be issued together. What can: the open records
   the blocks it read, and the next reads them first through `fs/promises`, eight files at a time,
   while PGlite is still compiling — so a cold disk and a virus scanner meet each file once, at the
   same time, before Postgres asks. Not after a replay, whose reads the next open will not repeat.
   **Unmeasured** — this machine cannot empty its page cache — so it is kept for being cheap (a few
   megabytes, bounded at 64) rather than for a number.

6. **The open says where its time went**: `unclean` (a `postmaster.pid` was left), `readyMs` (PGlite
   up, which includes any replay), `additionsMs`, the files and blocks read, and what the warm-up did.

## Consequences

- The next log from a slow laptop should show `the local database is up` with `unclean: false` after a
  shutdown, a window painted without waiting for it, and — if an open is still slow — which half.
- One more V8 isolate in the main process, about 10–20 MB.
- A crash of the thread rejects every call in flight and every later one, which is the state a
  database that would not open leaves behind. It is logged and not restarted.
- Nothing is vacuumed still, so the tables keep every dead row version. Not addressed here.
- `pg_wal` keeps its recycled segments — up to about 1 GB on disk — because `max_wal_size` is only
  consulted by a checkpointer PGlite does not have. They are not read at an open. Not addressed here.
- An installed app sees none of this until a desktop release (ADR 0101).
