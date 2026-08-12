# 0005 — How bytes get in and out of object storage

- **Status:** partially superseded by [0007](0007-every-byte-through-the-platform.md)
- **Date:** 2026-08-12

> The **transport** decided here — a presigned `PUT` straight to the bucket and a 302 to a presigned
> `GET` — was reversed by ADR 0007 after implementation showed what it cost the Content Security
> Policy and the deployment. Everything else in this record still holds: content addressing, digest
> verification before a blob may be served, refcounts, and reaching a blob only through a container.

## Context

Milestone 4 gives the platform its first non-text content: a file container holds a PDF or an image,
and later a mail plugin will store every attachment it mirrors. Four constraints narrow the field
before any design starts.

**The browser never holds S3 credentials** (`Note.md` D1: the platform is the only writer to object
storage). **ACL enforcement lives in exactly one guard** (CLAUDE.md §4.2) — but bytes are
deduplicated, so an object does not belong to one container and cannot carry an ACL of its own. **The
CSP forbids external origins** (D4, `connect-src 'self'`), and the bucket is an external origin. And
uploads are large: a 200 MB attachment must not travel through Node twice.

Deduplication is what makes the third and fourth constraints collide. Content addressing is worth
having — a mail thread where twelve people quote the same 4 MB slide deck should cost one object — but
the address is a digest of bytes the _client_ has, and the client is the one thing in the system whose
claims are not trustworthy. If the platform believes the digest it is told, then an account can upload
whatever it likes under the digest of a file it has never seen, and the next person to upload that
file really gets deduplicated onto the attacker's bytes. Content addressing without verification is a
content-substitution primitive.

## Options

1. **Upload through the API.** Simple, one code path, ACL and digest checked in one place. Every byte
   goes through Node twice (in from the client, out to the bucket) and a slow upload holds a
   connection and a request timeout for its whole duration.
2. **Presigned PUT, trust the client's digest.** One round trip, no bytes through the platform, and
   the substitution attack above.
3. **Presigned PUT, verify server-side.** The client computes the digest, asks for a ticket, uploads
   directly, and tells the platform it is done; the platform then reads the object back from the
   bucket, hashes it itself, and only then marks the blob usable. Bytes cross Node once, on a path
   nobody is waiting on interactively, and the digest is a fact rather than a claim.

For serving bytes back, the same tension appears in reverse: a presigned GET URL points at the bucket,
which `img-src 'self'` forbids. Either the platform proxies every byte, or something lets the browser
follow a link off-origin without loosening the policy.

## Decision

**Option 3, plus a redirect for downloads.**

An upload is three steps: `POST /api/blobs` (ACL, quota and size checks, deduplication, presigned
PUT), the PUT straight to the bucket, then `POST /api/blobs/:id/complete`, which streams the object
back, hashes it, and flips the row from `pending` to `ready`. **Only a `ready` blob is served,
deduplicated against or indexed**, so a half-finished or mismatched upload is invisible rather than
dangerous. A digest that does not match is deleted and the request fails.

Downloads are `GET /api/blobs/:id/content?containerId=…` answering **302 to a presigned GET**. A
redirect target is not re-checked against the Content Security Policy, so `img-src 'self'` and
`frame-src 'self'` stay exactly as strict as they are while the bytes still come straight from the
bucket. The disposition, filename and content type are set by the platform on the signature, not read
from whatever the bucket happens to have stored.

**Access is asked for through a container.** Every blob route takes a `containerId`, checks that a
`blob_reference` row joins the two, and then goes through `AclService.requireActor` — the same guard as
everything else. A blob is not an access-control subject; the containers that reference it are.

## Consequences

An upload costs three round trips and one server-side read of the object. The read is the price of
honest content addressing, and it is paid once per distinct file rather than once per upload — the
second person to upload the same slide deck pays nothing at all, not even the PUT.

Text extraction rides along on that read: the same job that verifies a digest queues the extraction
whose output the search index consumes, and it is stored on the blob, so ten containers referencing
one PDF extract it once.

The refcount is a column maintained in the same transaction as the reference rows rather than a
`count(*)`, because the orphan collector reads it for every candidate and recounting would make the
sweep quadratic in the number of attachments. That is a denormalisation, and the usual risk applies:
if a future code path inserts a `blob_reference` without going through `BlobService`, the count drifts
and the collector eventually deletes bytes something still points at. The collector's grace period
(`BLOB_GC_GRACE_SECONDS`, a day by default) is the safety margin, not the fix.

Reversing this means either proxying uploads (option 1, a small change confined to the routes) or
dropping deduplication (which would let the digest go unverified — but then the address may as well be
a random id, and every copy of every attachment costs storage).
