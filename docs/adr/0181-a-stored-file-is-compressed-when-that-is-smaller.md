# 0181 — A stored file is compressed when that is smaller

- **Status:** superseded by [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-16
- **Follows:** [ADR 0005](0005-blob-storage-and-uploads.md), [ADR 0007](0007-every-byte-through-the-platform.md),
  [ADR 0041](0041-the-local-copy.md), [ADR 0101](0101-the-installer-comes-from-the-instance.md),
  [ADR 0163](0163-storage-is-counted-by-triggers.md)

## Context

Object storage is the largest thing a deployment provisions: the OpenTofu configuration of the time asked
for 50Gi of it against 20Gi for Postgres, and the comment on it says why — "every blob a user uploads lands
here". Nothing has ever compressed any of it. Neither has the desktop app's local copy, which is
bounded by a limit the user chooses, so a byte saved there is a file that fits rather than one that
evicts something somebody wanted.

Measuring first, on the development instance's 404 objects, `zstd -3` against `gzip -6`:

| type            |   n | raw      | zstd-3 saves |
| --------------- | --: | -------- | -----------: |
| application/pdf | 263 | 5110 KiB |        27.6% |
| image/png       |  55 | 868 KiB  |     **2.4%** |
| image/svg+xml   |  11 | 115 KiB  |    **55.3%** |
| image/jpeg      |   3 | 38 KiB   |     **0.9%** |
| text/html       |  27 | 32 KiB   |        33.6% |
| text/calendar   |  37 | 14 KiB   |        23.9% |
| text/plain      |   7 | 161 B    |   **−34%** ¹ |

¹ seven files averaging 23 bytes, which a zstd frame makes larger.

Three things come out of that table and all three shaped the decision.

**The already-compressed formats are not worth attempting.** PNG at 2.4% and JPEG at 0.9% are the
codec doing its job; spending CPU to confirm it on every image on an instance is pure loss.

**Guessing from the content type does not work for the one type that matters most.** The 27.6% on
PDF is an average over a 2.1 MB pdfTeX paper that alone compressed **50%** and 230 fixtures that are
uncompressed by construction. A scan or a Word export saves nothing. PDF is the largest category of
user file on this instance and its compressibility is not a property of its media type.

**Small files go backwards.** zstd costs nine bytes of frame on incompressible input.

The bucket had one other thing in it. Of its 5.1 GiB, **5.06 GiB was `releases/`** — 45 desktop
installers, four of them byte-identical AppImages — against 12 MB of everything users had ever
uploaded. ADR 0101 left no delete route on purpose ("each publish supersedes what came before"), and
`latestPerPlatform` has always answered with exactly one row per platform, so every other artefact was
storage for something no API could reach.

## Options

For **where** compression happens:

1. **In the object store.** rustfs would have to do it; this build has no MinIO-style compression
   config (checked against the binary — there is no `mime_types`/`allow_encryption` key), so there was
   nothing to turn on.
2. **On the upload path.** `BlobStorage.write` demands a `ContentLength`, deliberately: without one
   the SDK falls back to a multipart upload that buffers parts in this process, which is the single
   thing the streaming path exists to avoid. A compressed length is not known until the stream ends.
   It would also never touch a byte that was already stored, which on a production instance is most
   of them.
3. **A background sweep.** It holds the whole object, so the length is known before the put, and it
   does not care when the bytes arrived.

For **what** to compress: an allowlist of types known to compress, against a denylist of types known
not to, with everything else measured.

## Decision

**A denylist, a measurement, and a one percent threshold — in one module both halves import.**

`@note/compression` holds the whole policy. Compression is attempted on everything except formats
whose _container_ is compressed (every raster codec, all video, the entropy-coded audio formats, zip
and every zip in a costume — `.docx`, `.odt`, `.epub`, `.jar`, `.apk` — and the web fonts). The result
is kept only if it is **at least 1% smaller**. So "does this file compress?" is answered by
compressing it, and the denylist is only an optimisation that skips a question already answered.

The list holds formats whose container is compressed and not formats that merely usually are, which is
why `application/x-tar`, `application/msword`, `image/bmp`, `image/tiff` and `audio/wav` are absent:
every one of them is commonly stored raw and compresses well.

**zstd at level 3.** Measured over this repository's source at 64 MiB: 74.5% at 165 MiB/s compressing
and 181 MiB/s decompressing, against gzip-6's 73.7% at 59 MiB/s and 156 MiB/s — the same ratio at
roughly three times the speed, so there is no trade to make. Node runs it on the threadpool, and both
runtimes have it (the server is Node ≥ 24; Electron 44 embeds Node 24.20).

**On the server, a sweep.** `BlobService.compact` takes a batch every five minutes: it considers every
blob exactly once, stamps `compacted_at` whether or not it compressed anything, and writes the
compressed form **under a new key**, repointing the row and leaving the old object for the orphan
collector. Once an instance has caught up, the partial index the sweep reads is empty and the query
that finds nothing is the whole cost. `BlobService.store` — renders and thumbnails, the one path that
already holds the file in memory — compresses inline instead and stamps itself as done.

**Four columns on `blob`**, and `size` is not one of them. `size` goes on meaning the length of the
_file_: the quota charges it, ADR 0163's storage page shows it, and a download declares it.
`stored_size` is the object, `encoding` is what is actually in the bucket, `compacted_at` separates
"tried and it was not worth it" from "not tried yet", and `superseded_key` remembers the object the
repoint orphaned. Nothing on the wire changed — `Blob` carries `size` and always did.

**On the desktop, the same module in `LocalStore.put`** — compressed, then sealed, in that order,
because AES-GCM output is indistinguishable from random and sealing first would leave nothing to
find. `bytes` stays what the row occupies, so the copy's limit and its eviction both get the benefit
without being told about any of this.

**And only the newest installer per platform is kept.** `ReleaseService.publish` prunes the rest, and
drops the replaced artefact when re-publishing a version renames it.

## Consequences

**A compressed object cannot be ranged by the store, so this process ranges it.** `openStored`
decompresses as a stream and slices the window out of it as it goes, never assembling the object. A
range it cannot interpret — a multipart range, anything malformed — becomes a plain 200 with the whole
body, which is allowed and is the only honest alternative to guessing what a header meant. The
saving grace is that the types needing `Range` are almost exactly the types the denylist refuses: what
is left is PDF, and pdf.js is happy with either answer.

**A read of a compacted blob costs a decompression.** At 181 MiB/s that is under a millisecond for
anything the compressible types produce, and it is paid on a path that was already doing a round trip
to the object store.

**Every reader had to be found**, and there were four: the content route, text extraction, and the two
byte-for-byte comparisons that deduplication rests on. The last of those is the one that would have
failed most quietly — `matchesStoredObject` compares an incoming upload against the stored object, and
a compacted object is not the file, so re-uploading a compacted file would have been refused as "these
bytes are not the file this digest already names". It also checks the stored length against `row.size`,
which is the wrong column for a compacted row. Both are covered by tests that fail when the
decompression is removed.

**The honest expected value is modest.** On a corpus of photographs, video and Office documents this
saves single digits; on one with SVG, CSV, logs and text it saves half of that slice. The backup
([0122](0122-a-restore-is-a-merge-not-a-rollback.md)) mirrors the bucket, so whatever is saved is saved twice.

**Writing compressed objects is off until an operator says otherwise, and that is the most important
line in this record.** A server from before this existed reads `storage_key` and serves the bytes; it
has never heard of `encoding`, so handed a compacted row it answers a zstd frame as though it were the
PDF — a corrupt download with a 200 on it, which is the worst shape a bug can have. A rolling deploy
runs both versions at once, and `replicas = 1` does not avoid it: Kubernetes starts the new pod before
retiring the old one, and a new pod that never passes its readiness probe leaves the old one serving
every request while the new one's sweep works through the bucket.

So `BLOB_COMPACTION_ENABLED` defaults to **false** and gates every path that writes a compressed
object — the sweep and `store` alike, checked inside `compact()` rather than only where the tick is
scheduled, so the flag means what it says however it is reached. The release that introduces this is
therefore purely additive: it reads `encoding` everywhere and writes nothing compressed. Turn it on
once every replica understands the column. There is no hurry, because what it compresses is what is
already stored.

Turning it off again stops new compaction and undoes none: a compacted row is still served from its
compressed object, because the read path does not consult the flag at all.

**A flag somebody has to remember is a poor answer on its own, so it is not the whole one.**
`npm run compact:blobs` (`packages/server/src/cli/compact-blobs.ts`) is the other half: a run an
operator starts deliberately, which reports what it would do, then does the whole instance to
completion rather than a batch at a time. `docs/runbooks/enable-blob-compression.md` is the procedure
around it, written to be followed by an agent — deploy with the flag off, scale the server to zero,
run the pass as a Job built from the Deployment's own pod template, set the flag, come back up. There
is also a path without downtime, safe for the same reason and shorter: once `kubectl rollout status`
reports the rollout complete, no pod of the previous version exists.

It ignores the flag on purpose. The flag governs what an instance does on its own while it is
serving; the CLI is a person at a terminal, and typing the command is the consent the flag stands in
for. It is interruptible and re-runnable — `compacted_at` means a second run reconsiders nothing.

This could not have been a migration. The work is reading and rewriting every object in a bucket that
may hold tens of gigabytes; SQL cannot touch object storage, and a deployment that waited for it would
be down for as long as the bucket is large. A migration adds the columns; the runbook moves the bytes.

**Reversing it is a script, and the script is `--undo`.** `BlobService.uncompact` restores every
compacted blob to the bytes that were uploaded, under the key those bytes hash to — which is what a
server that predates `encoding` goes looking for. Usually it is only a repoint, because the object
compaction replaced is still in the bucket until the collector's grace period is up; after that the
file is decompressed and written back. Run end to end over the development instance's 377 blobs:
compact, undo, then hash every object against the digest its row records — 375 matched and 0 did not
(the other two are 1- and 3-byte rows under a `test/` prefix whose objects were already absent).

**There is no rolling back to the previous installer.** It was never offered through the API, but it
was on disk. The way back from a bad release is now to build the previous version again and publish
it — which works, because `publishedAt desc` makes a freshly published older version the latest.
