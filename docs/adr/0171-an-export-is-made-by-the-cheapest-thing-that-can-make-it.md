# 0171 — An export is made by the cheapest thing that can make it

- **Status:** superseded by [0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-15
- **Amends:** [0114](0114-an-export-is-a-mime-type-the-type-offers.md) ("both producers go through one
  job" — they still do; they no longer both run in a browser), [0006](0006-background-jobs-and-the-render-service.md)
  (the render service is one of three producers)

## Context

ADR 0114 made an export a MIME type the container type offers, with two producers: the render
service photographing or printing `toExportable`, and the type answering for itself through
`toExportBytes`. It then put **both** on the export page in the render service's headless Chromium,
for D13's reason — an export must work with nobody watching.

That reason holds. The consequence did not survive being looked at from a chat message:

- **A picture pasted into a RocketChat message** is a `file` holding a PNG, and sending it asks for
  `image/png`. The job loaded `/export/<id>` in Chromium, mounted the file plugin, read the blob,
  base64'd it back to the render service, and stored it again. Byte-identical, so deduplicated — and
  with a second reference on the file, role `export`, saying the file had been made from itself. The
  chat reader follows that reference to draw "what this picture is a picture of", which is how a sent
  picture came to read "This is not shared with you" once the draft holding the file was deleted
  (fixed separately in `BlobService.exportedFrom`).
- **An event's iCalendar and a citation's BibTeX** are string building. Both functions are DOM-free,
  and both plugins already run a service; `toBibtex` was already in literature's service import graph.
  Each export still started a browser context, waited for a page to boot, and polled a selector.

What was wanted was the obvious shape: the plugin writes its export where it can, and hands the work
to the browser only when a browser is needed.

## Options

- **Keep everything in Chromium, short-circuit stored bytes in the tab.** Tried first: an offer
  carrying a `blobId`, read by `ctx.exports.render`. It fixed the picture and nothing else, it was a
  second export mechanism beside the type's own, and it did nothing for a job created without a tab.
  Rejected.
- **Run `toExportBytes` on the server.** It is a function in a browser bundle; the server has never
  loaded one (§5.2), and HyLiMo's needs a real layout.
- **Route on the server, by declaration** — chosen.

## Decision

A container type's manifest declares the exports it makes **without a browser**, in order:

```ts
exports: [{ from: "blob", configKey: "blobId" }]; // file
exports: [{ from: "service", mimeType: "text/calendar" }]; // calendar-event
exports: [{ from: "service", mimeType: "application/x-bibtex" }]; // literature
```

`ExportService.create` checks permission as before and then picks the first declaration that fits:

1. **`blob`** — `config[configKey]` names a blob this container references, verified, ready, **in
   exactly the requested type**. The job is created `done` with that blob. No job runs, nothing is
   copied, and no `export` reference is written. All three conditions matter: `config` is writable by
   anyone with `edit`, so a named blob the container does not reference would hand out somebody
   else's bytes, and one of another type is a conversion only a render can make.
2. **`service`** — the job is queued as `export.service`, which the API consumes: one
   `callBackend(pluginId, { action: "container.export", permission: "view", userId, payload })` with
   the requested type and the requester's name and address (a page reads `ctx.platform.user`; the
   envelope carries only an id). The service answers `{ data: <base64> }` and `complete` stores it
   exactly as it stores a render.
3. **Otherwise the render service**, unchanged.

**A service export that fails for any reason goes to the render service** — down, no token, an older
service without the action, an empty answer. The page's `toExportBytes` is kept for every such type,
so the same file is still made, the slow way. What a type _offers_ is still `exportFormats` in the
page, per container; only _where each file is made_ moved, and nothing on the client changed.

The calendar's iCalendar is one function for both callers, `eventAsIcs` in `lib/export.ts`, with the
two ways of reading an event's parts — a page's container API and documents, a service's platform
client and text projection — handed in as a reader. Two copies would be two answers to what an
exported appointment says, and ADR 0114's four `PUBLISH` properties are exactly what one copy keeps
and the other forgets.

## Consequences

- A file sent as itself — to a chat, into a mail — is its upload, immediately, with no job and no
  self-referencing `export` row.
- An event or a citation leaves without a browser as long as its service is up.
- **HyLiMo's SVG still renders in Chromium.** Its layout runs in a browser worker; `@hylimo/diagram`
  and `@hylimo/diagram-render-svg` could lay it out headless, but that is a second layout pipeline that
  can disagree with the one on screen (`DiagramExport.vue`), and it is not done here.
- A service's notes for an exported event are the notes' **text projection**, where the page reads
  the document's markdown. For a prose page they are the same; where they differ, the fallback page
  and the service can produce slightly different `DESCRIPTION`s.
- `plugins:sync` is needed after deploying, because the declarations live in `plugin.json`: a
  registry still holding the old manifest routes everything to the render service, which is slower
  and still correct.
- A new service-written format is a manifest line, a handler, and — so the fallback stays true — the
  page's `toExportBytes`. `packages/server/test/manifests.test.ts` holds the inventory and refuses a
  service export on a plugin with no service.
