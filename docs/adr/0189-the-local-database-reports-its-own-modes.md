# 0189 — The local database reports its own modes, and is set aside rather than deleted

- **Status:** superseded by [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-16
- **Follows:** [ADR 0182](0182-the-local-database-lives-on-a-sealed-disk.md),
  [ADR 0188](0188-the-copy-must-not-hold-the-main-process.md)

## Context

A Windows log from app 1.0.12, with a copy of 24,000–32,000 containers. The launch that moved the old
checkpoint onto the sealed disk worked. **Every launch after it** logged, about 100 ms after opening
the copy:

```
the local database could not be opened; starting again
RuntimeError: Aborted(). Build with -sASSERTIONS for more info.   (inside PGlite's callMain)
```

and then `harvested the local copy into the database` in 17.8 s, 18.6 s and 18.0 s. The database was
deleted and rebuilt on every launch. That is most of the report: a start of more than fifteen seconds,
"connecting" while nothing dialled, "starting…" with the disk busy.

None of those sessions ended with a clean shutdown, so an unclean exit was the first suspect. It is
not the cause. `SIGKILL`ed on this machine at eleven points — during `initdb`, mid-insert with a checkpoint every 1.5 s,
at 60,000 rows with no checkpoint at all — the datadir reopened every time (0.27–2.9 s, the long one
replaying WAL). A killed process loses nothing the operating system has already been handed, and every
write here is a `writeSync`; only a power cut would tear a page, and that is what `fsync = off` has
always accepted for a cache.

**The cause is the mode `lstat` reported.** PGlite mounts `SealedFilesystem` under Emscripten's `FS`,
and Emscripten enforces permissions itself from the mode it is given (`FS.ignorePermissions` is set to
false once the runtime is up): `mayLookup` needs an execute bit on a directory, and opening a file for
writing needs a write bit. The filesystem passed `statSync().mode` through. **On Windows libuv reports
`0o666` for everything, and never an execute bit** — the mode is built from file attributes, `0o444`
when read-only. So every directory of the datadir was `drw-rw-rw-`, and the first lookup inside
`global/` was refused.

Reproduced here by making `statSync` answer as Windows does, over a datadir that closed cleanly:

```
PANIC:  could not open file "global/pg_control": Permission denied
RuntimeError: Aborted(). Build with -sASSERTIONS for more info.
```

A PANIC is `abort()`, and the abort is all that reached JavaScript. It only happens on a launch that
**finds** a database. A datadir Postgres creates in the running process — `initdb`, or the migration's
`loadDataDir` — is created through Emscripten, whose node cache keeps the modes Postgres asked for and
never asks `lstat`. So each session worked, and no later one could open what it had written.

What is inferred rather than observed: that the user's machine reports those modes. libuv's
`fs__stat_assign_statbuf` is the evidence, and Node's own documentation says Windows reports no
execute bits; there is no Windows machine here to run it on. The reproduction injects exactly that
mode and produces exactly the user's error.

## Decision

1. **`SealedFilesystem` reports `0700` for a directory and `0600` for a file, whatever the disk says.**
   The same reasoning `chmod` is already ignored for: the files are one user's, in their own profile,
   and a bit the OS invents or withholds must not decide whether the app can read its own database.
2. **What Postgres says is kept.** PGlite forwards the database's standard error only in debug mode.
   The filesystem wraps `printErr` in `init` and keeps the last forty lines; the warning for a database
   that will not open carries them, and the datadir's shape — file count, bytes, the control file's
   size, WAL segments, and whether a `postmaster.pid` says the last session never shut down.
3. **A database that will not open is set aside, not deleted**, as `index.pgdata.unopened`, one
   generation, removed the next time a database opens. Deleting was right while "will not open" meant
   another key or a torn write; this bug is the proof it can also mean a fault of ours, and each of
   those deletions was the only copy of what the push had delivered (ADR 0137). A schema change is
   still deleted, because no later build will disagree with it.
4. **The rebuild does not hold the main process.** The sweep over the response cache ran as one
   synchronous block before the first statement — 1.09 s at 24,000 containers here — and now yields
   every 20 ms. Reading for it no longer marks each row used, which was a write per row, a commit per
   slice once it yielded, and an eviction order flattened to insertion order.

Separately, and found in the same log: `path.normalize("/")` is `"\"` on Windows, so the shell source
resolved a request for `/` to its cache directory and read it (`EISDIR` six times). URL paths go
through `posix.normalize`, and the cache answers only with a path that is a file.

## Measurements

| what                                                  | before             | after                |
| ----------------------------------------------------- | ------------------ | -------------------- |
| reopen a clean datadir with Windows modes             | PANIC, `Aborted()` | opens                |
| reopen after `SIGKILL` (11 points, up to 60,000 rows) | opens (0.27–2.9 s) | unchanged            |
| rebuild at 24,000 containers, total / longest stall   | 3.5 s / 1.11 s     | 2.9–3.1 s / 42–66 ms |
| the same rebuild on the user's machine, every launch  | ~18 s              | first launch only    |

## Consequences

- 1.0.12 and 1.0.13 lose the local database on every launch on Windows; this reaches nobody until an
  installer is built and published (ADR 0101). The first launch of that installer finds the datadir
  the previous session wrote and opens it — there is nothing to migrate.
- Up to one extra datadir's worth of disk can sit beside the live one after a failure, until a
  database next opens.
- The tests that fail with each fault put back: `sealed-fs-windows.test.ts` (the mode, and the kept
  output), `database-unopened.test.ts` (the reason and the set-aside), two in `projection.test.ts`,
  and `shell-source-windows.test.ts` with one in `shell-source.test.ts`.
