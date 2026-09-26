# 0006 — Background work is keyed jobs, and an export is a MIME type made by the cheapest producer that can make it

- **Status:** accepted
- **Date:** 2026-08-12
- **Revised:** 2026-09-15
- **Absorbs:** 0114, 0161, 0171
- **Related:** [0025](0025-an-unsent-message-is-a-container.md), [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md), [0036](0036-a-containers-text-is-its-plugins-answer.md), [0100](0100-a-token-is-not-a-session.md), [0198](0198-the-instance-is-served-on-a-real-name.md), [0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md)

## Context

The platform does work with nobody waiting: indexing a container that has stopped changing (`Note.md`
§3.6), pulling text out of a PDF, collecting orphaned blobs, rendering an export (D13). D13 says
background exports "must work with no client attached" — a workflow that mails a report, an agent that
exports a document.

A container's picture is a **Vue component from a plugin bundle**, so the platform cannot draw it
without a browser, and must not need the browser of the person who asked. That means a full client
session, unattended, on behalf of a user who has closed their laptop, in a process that runs plugin code.

And "export" first meant only a picture — `pdf | png` from that browser. It is the wrong answer, in a
plausible shape, for everything that is already a file: an event is iCalendar to every other system, a
citation is BibTeX, a file is its own bytes. Each had grown a private side channel, and an event
embedded in a mail went out as a photograph of an event card.

## Decision

### 1. Jobs are BullMQ on the existing Redis, keyed to debounce

`packages/server/src/jobs/queue.ts`. Redis is already there for the fan-out bus; BullMQ brings retries,
backoff and delayed, keyed jobs. **When Redis is unreachable, jobs run in-process** (`InlineJobs`), as
the bus degrades to a local bus: one instance still behaves correctly, it simply cannot scale. That
fallback is also what makes integration tests deterministic — `jobs.idle()` means everything has run. Queues carry a
prefix by `NODE_ENV` (`QUEUE_PREFIX` overrides it for two dev stacks on one machine), so a test run and
a dev server on one Redis never consume each other's jobs, while instances of one deployment share work.

**Debouncing is a key and a delay, not a timer**: BullMQ refuses a second job whose key is already
waiting, so indexing keyed on the container id turns fifty keystrokes into one index. **A keyed job must
be removed on completion as well as failure** — BullMQ rejects an id that exists _anywhere_, including
the completed set, so retained history would mean a container could never be reindexed. That cost an
hour to find. Jobs that must be re-enqueued while their first run is recorded (`workflow`,
`agent.turn` — a chat turn is a job kind, [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)) are deliberately not keyed.

PDF text uses `pdfjs-dist` in Node, the same library as the file viewer, rather than `pdftotext`: no
system dependency, one parser. OCR is a queued, best-effort external command (`OCR_COMMAND`), off by
default — an instance without a tesseract sidecar indexes images by title rather than failing.

### 2. The render service is its own process, with a token for one container

`packages/render-service` holds a headless Chromium and nothing else does. It has **no database and no
S3 credentials**: it talks to the platform over HTTP, uploads the result through the platform (stored as
a blob, [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md)), and reports outcomes on two internal callbacks guarded by a shared secret.

**The render token is scoped to one container and to reads**: a normal access token with `aud:
"render"` and the container id, minted when the job is created, after the requester's permission is
checked. The auth layer refuses it on anything but a `GET` and on any other container; the WebSocket
gateway refuses a `subscribe` to anything else. The principal is still the user who asked and
`AclService.require` runs as always — **the token narrows that user's session, never widens it.**

**What a render token may reach is an allowlist** (`enforceScope` in `server/src/auth/plugin.ts`): a
`GET` naming its own container (the blob content route reads it from `?containerId=`), and a literal
list of id-less metadata routes (`scopedMetadataRoutes`: `/api/auth/me`, `/api/plugins/runtime`,
`/api/container-types`). It was once a rule — "every uuid in the path is the scoped one" — and a query
string or no id at all fell through it: `GET /api/containers/contents?ids=…` and `/api/search` read the
requester's whole corpus from the process that runs plugin code. A route added later is refused until
somebody reaches for it on purpose.
Rejected: a platform-wide service token (a permanent ACL bypass) and the user's own access token (a
full-power credential in a Redis payload that expires under a backlog).

**The export page is loaded from loopback.** With `RENDER_SHELL_ORIGIN` set, `ShellProxy`
(`packages/render-service/src/shell-proxy.ts`) listens on an ephemeral loopback port — `/api` to
`API_ORIGIN` (upgrades included), everything else to the shell's in-cluster Service — and the job URL's
origin is swapped for it, path, query and token unchanged. The page only needs one origin serving the
shell and the API; loopback is a secure context to Chromium, and nothing outside the pod reaches it.
**`/api/internal` is refused** after the path is normalised as the platform reads it (dot segments,
percent-decoding, repeated slashes), since the pod's address is allow-listed and the page runs plugin
code. OpenTofu always sets it to `http://note-client.<namespace>.svc.cluster.local`
(`infra/tofu/workloads.tf`); unset, the job URL is loaded as is, which is right for a checkout.

Rejected: `ignoreHTTPSErrors` (turns off the one check a private CA exists for, in the process carrying
a live token), trusting the CA in the image (per-instance images; Playwright's Chromium ignored added
roots), an internal HTTP Service (not a secure context).

### 3. An export is a MIME type the container type offers

```ts
exportFormats?(ctx): Promise<ExportOffer[]>;                            // best first, per container
toExportBytes?(ctx, mimeType: string, view: ExportView): Promise<Blob>;
toExportable?(ctx): Promise<Component>;                                  // what a render draws
```

- **Per container, not per type.** A `file`'s best export is whatever was uploaded; a diagram that does
  not compile has no vector form until the next keystroke.
- **The order is the preference.** `negotiateExport` (`packages/protocol/src/exports.ts`) takes the first
  offer the destination `accepts`; mail says `*/*`, chat says `image/*, application/pdf`. So an event
  mailed goes as iCalendar and posted to a room goes as a picture, and **neither plugin knows what an
  event is** — the test of the design.
- **`rejects` beats a wildcard.** RocketChat refuses `image/svg+xml` by default, and `image/*` matches it.
  The chat composer reads the server's public `FileUpload_MediaTypeWhiteList`/`…BlackList`
  (`readUploadPolicy`) rather than guessing: an instance configured to accept SVG gets SVG. The server's
  list only narrows the composer's own intent, never widens it; an empty deny list is a server with no
  blacklist, a _missing_ one is a server nobody asked, and only the second gets the stock default.
- **A person may override per embed in the source**: `!embed[…]{export=text/calendar}`, from the card's
  ⋯ menu. In the markdown for the reason a width is: it moves with the text, undoes in one step, and only
  unsent text carries one.
- `renderedMimeTypes` is `application/pdf` and `image/png` — what Chromium has. Each offer says `via:
"render" | "type"`, because they overlap: a diagram's PDF comes from the browser, a `file` holding a
  PDF answers with **that** PDF. `ExportView` mounts `toExportable` only if `toExportBytes` asks
  (`view.mount()`). `export_job.format` is a `mime_type`.

**An exported event is not an invitation, and four properties differ** — each wrong on a first attempt,
none visible in a green build (pinned in `packages/plugins/calendar/test/invitations.test.ts`):
**`METHOD:PUBLISH`, never `REQUEST`** (a `REQUEST` invites readers to a meeting nobody called); **no
`ATTENDEE`** (RFC 5546 forbids it in a `PUBLISH`); **`ORGANIZER` kept** (RFC 5546 requires it — the
meeting's organiser for somebody else's, this user for ours — so a reply still reaches them); **the
event's own `SEQUENCE`**, not 0, or the export announces a revision older than the invitation the
recipient accepted ([0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md)). **A series goes out with its exceptions in it**
(`exceptionsFrom`); **an exception exported alone is a plain appointment** — its own `UID`, no
`RECURRENCE-ID`, since a reader never sent the series would file an orphan anywhere.

### 4. Each export is made by the cheapest thing that can make it

A type's manifest declares the exports it makes **without a browser**, in order
(`containerTypeManifestSchema.exports`). `ExportService.create` checks permission and picks the first
that fits:

1. **`{ from: "blob", configKey }`** (the `file` type): `config[configKey]` names a blob this container
   **references, verified, ready, in exactly the requested type** — the job is created `done` with that
   blob. No job runs, nothing is copied, no `export` reference is written. All three conditions matter:
   `config` is writable by anyone with `edit`, so an unreferenced blob would hand out somebody else's
   bytes, and another type is a conversion only a render can make.
2. **`{ from: "service", mimeType }`** (`calendar-event` → `text/calendar`, literature →
   `application/x-bibtex`): an `export.service` job the API consumes, calling `container.export` on the
   plugin's service (`permission: "view"`, with the requester's name and address). The answer is stored
   as a render's is.
3. **Otherwise the render service.** A service export that fails for **any** reason — down, no token, an
   older service, an empty answer — goes there too; the page's `toExportBytes` is kept for every such
   type so the same file is still made, slowly.

**A service export reads as the service, not as the requester**, so it must never follow an id taken from
`config`: the calendar resolves an event's notes only among the event's own children (`notesUnder`), since
`notesId` as given would read any document on the instance (security review 2026-09-17, M1).

What a type _offers_ is still `exportFormats` in the page; only where each file is made moved. The
calendar's iCalendar is one function, `eventAsIcs` (`lib/export.ts`), for both callers, with the two
ways of reading an event handed in — two copies would forget the four properties above.

## Consequences

- Exports work with nothing open. They cost a Chromium, the one component that cannot scale to zero
  cheaply; `npm run check` does not launch it — the path is covered by an integration test with a stubbed
  renderer and an end-to-end test that runs the real one when a Chromium is present.
- A file sent as itself is its upload, immediately. An event or citation leaves without a browser while
  its service is up. HyLiMo's SVG still renders in Chromium: a headless layout would be a second pipeline
  that can disagree with the screen.
- A service export of an event takes its notes from the **text projection**, the page from the markdown;
  where those differ the two `DESCRIPTION`s can differ.
- The export page bypasses the gateway, so the gateway's body-size and timeout policies do not apply to
  it, and rate limiting keys a render by the pod's address. A future NetworkPolicy must let the render
  pod reach `note-client`. A projection that built an absolute link from `window.location` would point
  at loopback; none does.
- Manifest declarations need `plugins:sync` after a deploy; until then everything routes to the render
  service, slower and still correct. `packages/server/test/manifests.test.ts` holds the inventory and
  refuses a service export on a plugin with no service. A new service-made format is a manifest line, a
  handler, and the page's `toExportBytes` so the fallback stays true.
- `exportFormats` is a function in a browser bundle, so it cannot be checked with the manifest; the
  export page checks it and fails the job naming the type and format.
- Reversing the render token is small (minted in one place, checked in two). Reversing BullMQ is not:
  delayed keyed jobs are load-bearing for the debounce.
- **Not built:** a user-facing "Export" action on a container (`Note.md` §5.2), a workflow node, an agent
  operation. The two composers ([0025](0025-an-unsent-message-is-a-container.md)) are the only callers of `POST /api/containers/:id/export`.

## History

- 2026-08-12 — BullMQ with in-process fallback; keyed debounce; a render service with a container-scoped
  read token; `pdfjs-dist`; optional OCR (was ADR 0006).
- 2026-09-03 — An export is a MIME type the type offers, negotiated against what the destination
  accepts and rejects; iCalendar, BibTeX, files as themselves, real SVG (was ADR 0114).
- 2026-09-15 — The render service loads the export page from a loopback proxy (was ADR 0161).
- 2026-09-15 — Manifest-declared exports from a blob or the plugin's service skip the browser (was ADR
  0171).
