# 0006 — Background jobs, and how a render sees a container

- **Status:** accepted
- **Date:** 2026-08-12

## Context

Milestone 4 introduces the first work the platform does with nobody waiting: indexing a container that
has stopped changing (`Note.md` §3.6), pulling text out of a PDF, collecting orphaned objects, and
rendering an export (D13). D13 is explicit that background exports "must work with no client
attached" — a workflow that mails a report, an agent that exports a document.

Rendering is the hard one. A container's exportable projection (§5) is a **Vue component from a plugin
bundle**: the platform cannot render it without a browser, and it must not need the browser of the
person who asked. So the render service drives a headless Chromium over a minimal shell page that
mounts the plugin exactly as a tab would — which means that page has to authenticate, load the plugin
registry, fetch the container, and subscribe to its CRDT document over the WebSocket.

That is a full client session, running unattended, on behalf of a user who has closed their laptop.
Whatever credential it holds is a bearer token in a process whose whole job is to execute untrusted-ish
plugin code against remote content.

## Options

For the queue:

1. **Postgres as the queue** (`SELECT … FOR UPDATE SKIP LOCKED`). No new dependency, transactional with
   the content. Polling latency, and a second implementation of everything BullMQ already has —
   retries, backoff, delayed jobs, deduplication by id.
2. **BullMQ on the Redis that already exists** for the fan-out bus (§4). One more library, no new
   service, and delayed-plus-keyed jobs give debouncing for free.

For the render's credential:

1. **A platform-wide service token** that may read anything. Simple, and it makes the render service a
   permanent ACL bypass — exactly the "one guard" rule's counterexample.
2. **The requesting user's own access token**, passed into the job. It expires in fifteen minutes, it
   is a full-power credential sitting in a Redis payload, and a queue backlog silently breaks exports.
3. **A token scoped to one container and to reads**, minted when the job is created and after the
   requester's permission has been checked, valid for minutes.

## Decision

**BullMQ on the existing Redis, and a container-scoped read-only render token.**

Queues degrade to running jobs in this process when Redis is unreachable, exactly as the fan-out bus
degrades to a local bus: a single instance still behaves correctly, it simply cannot be scaled. That
fallback is also what makes the integration tests deterministic — `jobs.idle()` means "everything has
run" rather than "probably".

Debouncing is not a timer anywhere in the application: a job carries a **key** and a delay, and BullMQ
refuses a second job with a key that is already waiting. Indexing keys on the container id, so fifty
keystrokes produce one index. The consequence, which cost an hour to find, is that keyed jobs must be
removed on completion as well as on failure — BullMQ rejects an id that still exists _anywhere_,
including in the completed set, so a retained history would mean a container could never be reindexed.

The render token is a normal access token with two extra claims: `aud: "render"` and the container id
it may address. The auth layer refuses it on anything but a `GET`, and refuses it for any container id
other than its own; the WebSocket gateway refuses a `subscribe` to anything else. The **permission
check itself is unchanged** — the principal is the user who asked, and `AclService.require` runs as it
always does. The token narrows what that user's session may reach; it never widens it.

The render service is its own package and its own process (`packages/render-service`): it holds a
Chromium, and nothing else in the system should have to. It talks to the platform over HTTP like any
other client, with a shared secret for the two internal callbacks that report a job's outcome. It gets
no database credentials and no S3 credentials — the rendered file is uploaded through the platform,
which stores it as a blob like any other bytes (ADR 0005).

## Consequences

Exports work with nothing open, which is the requirement. They also cost a Chromium: the render
service is the one component that cannot be scaled to zero cheaply, and `npm run check` does not launch
it — the export path is covered by an integration test that stubs the renderer and by an end-to-end
test that runs the real one only when a Chromium is present.

Text extraction uses `pdfjs-dist` in Node rather than the `pdftotext` binary `Note.md` §3.6 names. The
spec's choice is better at extraction; this one has no system dependency, and the same library already
ships in the file plugin's viewer, so a PDF is parsed by one implementation in both places. OCR keeps
the spec's shape — a queued, best-effort, external command (`OCR_COMMAND`) — and is off by default,
because an instance without a tesseract sidecar should index images by their titles rather than fail.

Reversing the render token is a small change (it is minted in one place and checked in two). Reversing
BullMQ is not: delayed keyed jobs are load-bearing for the debounce, and a Postgres queue would have to
reproduce them.
