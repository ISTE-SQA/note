# 0005 — A blob is content-addressed, verified by the platform, and every byte goes through it

- **Status:** accepted
- **Date:** 2026-08-12
- **Revised:** 2026-09-16
- **Absorbs:** 0007, 0181
- **Related:** [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), [0101](0101-installers-and-updates-come-from-the-instance.md), [0163](0163-storage-is-counted-by-triggers.md), [0227](0227-a-file-is-taken-by-the-machine-it-was-chosen-on.md)

## Context

A file container holds a PDF or an image, and plugins (mail, first of all) store every attachment they
mirror. Four constraints narrow the design. **The browser never holds object-store credentials** (the
platform is the only writer). **ACL enforcement lives in exactly one guard** — but bytes are
deduplicated, so an object does not belong to one container and cannot carry an ACL of its own. **The
CSP forbids external origins** (`connect-src 'self'`), and the bucket is one. And files are large.

Content addressing is worth having — a thread where twelve people quote the same 4 MB deck should cost
one object — but the address is a digest of bytes the _client_ has. If the platform believes the digest
it is told, an account can upload anything under the digest of a file it has never seen, and the next
person to upload that file is deduplicated onto the attacker's bytes. **Content addressing without
verification is a content-substitution primitive.**

Object storage is also the largest thing a deployment provisions (the OpenTofu configuration of the time
asked for 50Gi against 20Gi for Postgres), and nothing stored in it was compressed.

## Options

- **Presigned `PUT` to the bucket and a 302 to a presigned `GET`** was built first and reversed. It
  needed a `connect-src` exception baked into the client at build time, a bucket CORS rule no code here
  could verify, a `/link` route handing signatures out (a bearer token in a URL), and a second full read
  of every object to verify its digest. Do not reintroduce it; if a busy instance needs relief, put a
  reverse proxy in front.
- **Compression inside the object store** — rustfs has no compression setting to turn on.
- **Compression on the upload path** — `BlobStorage.write` demands a `ContentLength` (without one the
  SDK buffers multipart parts in this process), and a compressed length is unknown until the stream
  ends. It would also never touch what is already stored.

## Decision

### 1. Addressing and access

- **Content-addressed and deduplicated by digest, and the digest is computed by the platform** while the
  bytes stream past. **Only a `ready` blob is served, deduplicated against or indexed**; a digest that
  does not match is deleted and the request fails.
- **A blob is not an access-control subject.** Every blob route takes a `containerId`, requires a
  `blob_reference` row joining the two, and goes through `AclService.requireActor`. The containers that
  reference a blob are what is permissioned.
- `blob.refcount` is a column maintained in the same transaction as the reference rows, not a
  `count(*)`: the orphan collector reads it for every candidate. Any code path that inserts a
  `blob_reference` without `BlobService` makes the count drift and the collector eventually deletes
  bytes something still points at. `BLOB_GC_GRACE_SECONDS` (a day by default) is the safety margin, not
  the fix.
- Text extraction is a job queued once the blob is ready and stored on the blob, so ten containers
  referencing one PDF extract it once.

### 2. Transport: the store is addressed by the server process and nothing else

No credential, signature, URL or store address reaches the browser, or even the protocol types.

- **Upload is two steps:** `POST /api/blobs` (ACL, quota, size, deduplication) returns a ticket;
  `PUT /api/blobs/:id/content?containerId=…` streams into the store while hashing and ends with the
  verified blob. The PUT's scope calls **`removeAllContentTypeParsers()`** — a catch-all is not enough,
  because Fastify's JSON and text parsers consume the body first (a `text/plain` upload once arrived as
  zero bytes). `bodyLimit` does not apply to a parser that declines to read; `BlobService` enforces the
  size as it counts.
- **The ticket may name the id** (`CreateUploadRequest.id`), for a client that had to hand one out
  before it could ask — the desktop and Android apps, which take a file at once and deliver it from
  their outbox ([0227](0227-a-file-is-taken-by-the-machine-it-was-chosen-on.md)). New bytes are stored
  under it; bytes already held under another id are reached through it as a `blob_alias`, resolved at
  every door of `BlobService`. An id naming other bytes is refused, and an alias grants nothing.
- **Download** is `GET /api/blobs/:id/content`, streamed, with `Range` passed through — and answered
  by the desktop and Android origin for a blob it holds
  ([0226](0226-a-video-streams-by-range-and-keeps-a-still-beside-it.md)). Disposition, content type and
  filename come from the platform's rows, so a rename changes the next download's name.
- **The media cookie** `note_media` is how an `<img src>` or `<a download>` authenticates: the same
  signed access token, `path=/api/blobs`, `httpOnly`, `SameSite=Strict`, accepted **only** on a `GET` of a
  `/content` route. It authenticates; `AclService` still decides.

### 3. Compression at rest

`@note/compression` holds the one policy both server and desktop import: **zstd level 3, attempted on
everything except a denylist of formats whose _container_ is compressed** (raster images, video,
entropy-coded audio, zip and every zip in a costume — `.docx`, `.epub`, `.apk` — web fonts), **kept only
if at least 1% smaller.** Content type cannot predict PDF (a pdfTeX paper halves, a scan saves nothing),
so the answer comes from compressing. Formats that are merely usually compressed (`x-tar`, `msword`,
`bmp`, `tiff`, `wav`) are not on the list. zstd-3 matches gzip-6's ratio at about three times the speed.

- **Server:** `BlobService.compact`, a keyed sweep on its own interval, considers every blob exactly once,
  writes the compressed form **under a new key**, repoints the row and leaves the old object to the
  orphan collector. `BlobService.store` (renders, thumbnails) compresses inline. Columns on `blob`:
  `stored_size`, `encoding`, `compacted_at` ("tried" vs "not yet"), `superseded_key`. **`size` stays the
  file's length** — quota, the storage page ([0163](0163-storage-is-counted-by-triggers.md)) and downloads use it; nothing on the wire
  changed.
- **Reads decompress.** A compressed object cannot be ranged by the store, so `openStored` decompresses as
  a stream and slices the window out; a range it cannot interpret gets a plain 200. Every reader must go
  through this — including `matchesStoredObject`, the deduplication comparison, which would otherwise
  refuse a re-upload of a compacted file.
- **Desktop:** `LocalStore.put` compresses, then seals — in that order, because AES-GCM output is
  incompressible. `bytes` stays what the row occupies, so the copy's limit and eviction benefit
  unprompted.

**`BLOB_COMPACTION_ENABLED` defaults to false and gates every path that writes a compressed object**
(checked inside `compact()`, not only where the tick is scheduled). A server that predates `encoding`
serves a zstd frame as the file — a corrupt download with a 200 — and a rolling deploy runs both
versions at once. Turn it on once every replica understands the column. Turning it off stops new
compaction; the read path never consults the flag. `npm run compact:blobs`
(`packages/server/src/cli/compact-blobs.ts`) compacts a whole instance deliberately and ignores the flag
(typing it is the consent); `--undo` restores every blob to its original bytes under the key they hash
to. `docs/runbooks/enable-blob-compression.md` is the procedure. This could not be a migration: SQL cannot
touch object storage.

### Each upload attempt is its own object

An upload never writes the digest's key with unverified bytes (security review 2026-12-14, M9). Each attempt streams
to its own `uploads/<uuidv7>` key and is hashed on the way; on a match it is promoted under a `for update`
lock on the row — copied server-side to `blobs/aa/bb/<sha>` when the row is pending or its object is gone,
compared as a duplicate when another attempt got there first. A mismatch deletes only the attempt's own
object and leaves the pending row, which another account's honest upload may still be filling. The
collector removes `uploads/` keys older than a fixed one-day lease, read from the UUIDv7.

A duplicate is compared to the end before it is answered: the whole upload is read and hashed up to the
row's size, so a refusal no longer says at which byte it differed (L18). A later ticket on a pending row
refreshes its clock and size and may raise `safety` to `unsafe`; it never changes `contentType` or clears
the flag, and `store` keeps an existing row's type (L19). A file's text is read only through a verified
reference to a ready blob. A `HEAD` of a blob is answered from the row and never opens the object (L20).

## Consequences

- Every byte crosses this process once in and once per download, streamed, never buffered. The cost is
  throughput, and the CSP has no external origin in it.
- A read of a compacted blob costs a decompression, well under a millisecond for what compresses. The
  expected saving is modest on photos and Office files, large on SVG, text and logs; the bucket backup
  ([0122](0122-a-restore-is-a-merge-not-a-rollback.md)) saves it twice.
- The types that need `Range` (media) are almost exactly the denylisted ones; PDF is left, and pdf.js
  accepts either answer.
- A blob's facts reach a copy through its containers: attaching or dereferencing a file bumps the
  container's `rev`, and `setSafety` touches every container that references the blob, so the change
  feed carries them ([0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)).

## History

- 2026-08-12 — Content addressing, platform-verified digests, refcounts and container-scoped access; transport by presigned URLs (was ADR 0005).
- 2026-08-12 — Presigned transport reversed: every byte streams through the platform, digest in-stream, `note_media` cookie (was ADR 0007).
- 2026-09-16 — zstd compression at rest on server and desktop, behind `BLOB_COMPACTION_ENABLED` (was ADR 0181; its installer pruning is in [0101](0101-installers-and-updates-come-from-the-instance.md)).
- 2026-10-09 — The desktop and Android origin answers `Range` for a blob it holds, so a video on the device seeks ([0226](0226-a-video-streams-by-range-and-keeps-a-still-beside-it.md)).
- 2026-10-09 — A ticket may name the blob's id, honoured as the row's or as an alias of it, for a file taken offline by the apps ([0227](0227-a-file-is-taken-by-the-machine-it-was-chosen-on.md)).
- 2026-12-15 — Upload attempts get their own key and are promoted after verification; duplicates answered at the end; a later ticket cannot retype a row; `HEAD` answered from the row (security review 2026-12-14).
