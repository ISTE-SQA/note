# 0007 — Every byte goes through the platform

- **Status:** superseded by [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-12
- Supersedes the transport half of [0005](0005-blob-storage-and-uploads.md).

## Context

[ADR 0005](0005-blob-storage-and-uploads.md) had the browser talk to object storage directly:
presigned `PUT` on the way in, a 302 to a presigned `GET` on the way out. The reasoning was that a
200 MB attachment should not cross Node twice, and it is the arrangement most S3-backed applications
end up with.

Implementing it exposed what that costs, and the bill was larger than the ADR anticipated:

1. **The Content Security Policy had to name an external origin.** A presigned `PUT` is by
   construction on the store's origin, and `connect-src 'self'` refuses it. D4's isolation claim rests
   on that directive being exactly `'self'`, and the entry that had to be added was neither derivable
   from the code nor constant across deployments — it had to be baked into the client bundle at build
   time from the environment.
2. **The bucket needed a CORS rule**, because anything that _parses_ a blob — the PDF viewer — does a
   `fetch` that follows the redirect cross-origin. So a correct deployment now required a bucket
   policy that no code in this repository could enforce or verify.
3. **A second credential appeared anyway.** A presigned URL cannot be used by an `<img>` or an
   `<a download>` through the platform's route, so a `/link` endpoint was added to hand the signature
   over — which is a bearer token in a URL, the thing presigning is supposed to keep server-side.
4. **The digest needed a separate verification pass.** Since the platform never saw the bytes, it had
   to read the finished object back out of the store to hash it — a second full transfer, on the same
   network, for every distinct upload.

Put together: three moving parts outside the server (a CSP entry, a bucket CORS policy, a signature
format), one extra credential shape, one extra full read of every file — to save one pass through
Node.

The user's instruction was direct: everything should go through the backend.

## Options

1. **Keep 0005.** Fastest transfer path; the four costs above stand.
2. **Reverse-proxy the store under the platform's origin** so presigned URLs are same-origin. Signatures
   are host-bound and path-bound, so this only works if the proxy preserves both — which means claiming
   the bucket's path prefix at the application's root and reproducing it in every ingress. The CSP
   problem goes away; the deployment coupling gets worse.
3. **Proxy the bytes.** `PUT` to a platform route that streams into the store while hashing; `GET`
   from a platform route that streams out of it. Node is in the data path.

## Decision

**Option 3.** The store is addressed by the server process and by nothing else — no credential, no
signature, no URL, not even its existence in the protocol types.

What this deletes, rather than moves:

- the `connect-src` exception, and with it the build-time `S3_PUBLIC_ORIGIN`;
- the bucket CORS rule, and `S3_PRESIGN_TTL`;
- the `/api/blobs/:id/link` route, and the `link()` method on the plugin API;
- `POST /api/blobs/:id/complete` — the digest is computed **while the bytes stream past**, so there is
  no separate read-back and no window in which an unverified object exists. An upload is two steps
  now, not three, and the second one ends with the verified blob.

Two things had to be added to make it work:

- **`removeAllContentTypeParsers()` in the upload route's scope.** Fastify's built-in parsers consume
  the request before a handler runs; a catch-all is not enough, because `text/plain` and
  `application/json` already have one. This was found by a `text/plain` upload arriving with zero
  bytes while the client believed it had sent a file.
- **A media cookie** (`note_media`), which is how an `<img src>` or an `<a download>` authenticates:
  those carry cookies and nothing else, and the access token lives in memory by design. It holds the
  same signed access token, scoped to `path=/api/blobs`, `httpOnly`, `SameSite=Strict`, and is
  accepted **only** on a `GET` of a `/content` route. It authenticates; it decides nothing —
  `AclService.require` still answers every permission question.

Range requests are passed through to the store, so a media element can seek and an interrupted
download can resume.

## Consequences

Every byte now crosses this process once on the way in and once per download. It is streamed, never
buffered, so the cost is throughput and connection time rather than memory — but a busy instance
serving large attachments will feel it, and the answer when it does is a reverse proxy in front (option
2's plumbing, added when there is a reason) rather than reopening the browser-to-bucket path.

What the platform gets back is a single place where a permission is checked, a policy with no external
origins in it at all, and a deployment whose correctness does not depend on a bucket policy nobody in
this repository can see. The `Content-Disposition`, the content type and the file name are decided from
the platform's own rows rather than from whatever the store recorded, which also means a rename
changes what the next download is called.

Reversing this is a routes-and-client change; the service keeps its shape either way, since
`BlobStorage` was already the only thing that spoke to the store.
