# 0114 — An export is a MIME type the container type offers

- **Status:** superseded by [0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-03
- **Amends:** [0006](0006-background-jobs-and-the-render-service.md) (the render service is now one of
  two producers, and no longer the only one), [0025](0025-an-unsent-message-is-a-container.md) (an embed still
  leaves as a file; it is no longer always a picture)
- **Follows:** [0030](0030-an-export-remembers-what-it-was.md) (the blob still knows what it came
  from), [0036](0036-a-containers-text-is-its-plugins-answer.md) (the same split, for `toText`)

## Context

Export had one axis and it was a picture.

```ts
export const exportFormats = ["pdf", "png", "svg"] as const;
```

A closed union in the protocol, with one producer behind it: the render service, loading a container's
`toExportable` in a headless Chromium and photographing or paginating it (D13, ADR 0006). `svg` was
refused unconditionally — Chromium has no third mode — so in practice there were two. Both consumers
asked for the same one, spelled at the call site:

```ts
const outbound = await exportEmbeds(ctx, markdown, { storeIn: draft.id, format: "png", … });
```

That is the right answer for the types the pipeline was built for. A document, a table and a
bibliography are things you print; a picture of one is a copy of one.

**It is the wrong answer, in a plausible shape, for everything that is already a file.** Three of
those were in the tree, and each had grown a private channel to get around it:

- **An event** is an iCalendar object to every other system in the world. The calendar plugin could
  write one — `writeIcs` has existed since invitations did — but it was reachable only from the invite
  button, through the `contacts.sendInvitation` capability. So an event _invited_ went as an
  appointment and the same event **embedded in a mail** went as a photograph of an event card.
- **A citation** is a BibTeX entry. `literature.copyBibtex` put one on the **clipboard**, which is a
  fine gesture and was the only one. A citation dropped into a mail went as a picture of a citation,
  for a recipient who was going to paste it into a reference manager.
- **A file** is its own bytes. `FileExport.vue` drew the viewer and the render service screenshotted
  it, so embedding a PDF in a mail attached a PNG of its first page, and embedding a spreadsheet
  attached a picture of the card that says "spreadsheet, 44 KB, download".

None of the three was a bug in the pipeline. The pipeline had one answer and it was wrong here.

Two smaller things fell out of the same shape. `plugin-api` carried a **second, unrelated**
`ExportFormat = "pdf" | "svg" | "png" | "html" | "markdown"`, with two members nothing had ever
produced. And `toExportable(ctx, format)` was handed a format that **no implementation read** — all
seven were `async toExportable(): Promise<Component>`.

## Decision

**An export is a MIME type, and the container type says which ones it can produce.**

```ts
exportFormats?(ctx: ContainerContext): Promise<ExportOffer[]>;   // best first
toExportBytes?(ctx: ContainerContext, mimeType: string, view: ExportView): Promise<Blob>;
toExportable?(ctx: ContainerContext): Promise<Component>;        // unchanged, minus the dead argument
```

Four things about that, and each is load-bearing.

**It is a function, not a constant, and it is per container.** A `file`'s best export is whatever was
uploaded, which is not knowable until somebody has; a diagram that does not compile has no vector form
today and will have one after the next keystroke. A static table would have to answer for a type.

**The order is the preference.** `negotiateExport` walks the type's list and takes the first entry the
destination accepts. A number would have said the same thing worse — two plugins would disagree about
what `10` meant. The consumer says what it takes and nothing else:

```ts
accepts: ["*/*"]; // mail: anything a mail server carries
accepts: ["image/*", "application/pdf"]; // chat: what a room previews, then a download card
```

So an event mailed anywhere goes as iCalendar and the same event posted to a room goes as a picture,
and **neither plugin knows what an event is**. Mail did not learn about calendars; the chat plugin did
not learn to exclude them. That is the whole test of the design.

**A person may override it, per embed, in the source.** `!embed[…]{export=text/calendar}`, written by
the ⋯ menu on the card. It lives in the markdown for the reason a width does (ADR 0001) — it moves
with the text under a splice, undoes in one operation, copies by being copied — and that also gets its
lifetime right for free: the only text that carries one is text that has not been sent.

**Both producers go through one job.** A plugin-produced export still happens on the export page, in
the render service's browser, because D13's reason is unchanged: an export must work with nobody
watching. A workflow that mails a report and an agent that exports a diagram reach the same code a
person's button does — and a type whose bytes are the picture its layout engine painted has a browser
to paint in. `ExportView` mounts `toExportable` only if `toExportBytes` asks for it (`view.mount()`),
so a calendar writing iCalendar from its own fields mounts nothing.

`renderedMimeTypes` is now `["application/pdf", "image/png"]` — what Chromium actually has. Each offer
declares `via: "render" | "type"`, because the two overlap and the overlap is the interesting case: a
diagram's PDF should come from the browser, which keeps its vectors, and a `file` holding a PDF must
answer with **that** PDF and not a printout of a viewer showing it. Both are `application/pdf`.

## Consequences

The three side channels are retired. An event exports as `text/calendar`, a citation as
`application/x-bibtex`, a file as itself — and a file exported as itself resolves to **the blob it
already was**, because the platform stores by digest. Verified: the job came back pointing at the
upload's own blob id, byte-identical.

**SVG is real** (PLAN item 22). The render service's refusal was correct while nothing could produce
one; HyLiMo's layout engine paints an inline `<svg>` with its subsetted fonts in a `<style>` inside it,
and `toExportBytes` serialises that element. The file opens standalone with its typefaces intact.

**Two pre-existing bugs surfaced on the way, and both were in Hylimo.** Its `toExportable` returned the
interactive `DiagramView`, which never set `data-export-ready` — so _every_ diagram export, in every
format, waited out the page's twenty-second timeout. And the export page is a block with no height, so
`h-full` resolved against nothing, the canvas was zero pixels tall, and sprotty's fit divided by it:
`transform="scale(0.01) translate(100000,NaN)"`. A diagram had never been exportable at all. It is now
sized by its own aspect ratio, the way an embed is and for the same reason, and reports readiness once
the layout engine has stopped changing its mind.

**An export is not an invitation, and the difference is four properties.** The same writer produces
both over the same `UID` space, so `toExportBytes` was reviewed against `invitationFor` line by line
and two of the four were wrong on the first attempt — neither visible in a green build, because the
file is well-formed and plausible either way:

- **`METHOD:PUBLISH`, never `REQUEST`.** A `REQUEST` makes the sender the organiser of a meeting the
  reader is now invited to and expected to answer; attaching one to a message that merely _mentions_
  an appointment would invite its readers to a meeting nobody called. `applyResponse` hard-guards on
  `REPLY`/`CANCEL`, so a published copy is inert on the response path, and `MailBody`'s `isResponse`
  leaves it as an ordinary "Add to calendar" offer with no RSVP.
- **No `ATTENDEE`**, which RFC 5546 also forbids in a `PUBLISH`: the guest list is not part of "here is
  when it is".
- **`ORGANIZER` kept**, which the first attempt dropped by running it together with the guest list.
  They are different questions — RFC 5546 _requires_ one for a `PUBLISH`, and who is running an
  appointment is part of the appointment. `fields.organizer` for a meeting somebody else called, this
  user for one of ours; the same pair `invitationFor` sends.
- **`SEQUENCE` is the event's**, not zero. It is the number every other client uses to tell an update
  from a duplicate (ADR 0071), so an export that said 0 announced a revision _older_ than the one the
  recipient already holds under that `UID` from the invitation they accepted — at best ignored, at
  worst overwriting the meeting they are in with a copy that has no `ATTENDEE` line and therefore no
  them.

Exporting a meeting somebody else called therefore re-publishes it under **their** `UID` and **their**
`ORGANIZER`, so a reply still reaches them. `packages/plugins/calendar/test/invitations.test.ts` pins
all four.

**`ctx.platform.user` was empty for every plugin during an export**, found by an appointment coming out
with no `ORGANIZER` line. `ExportView` called `api.setSession`, which stores the access token and
nothing else — the _user_ lives in `state/auth.ts`, whose `adopt()` was module-private, so the account
fetched from `/api/auth/me` one line earlier went nowhere. It is `adoptSession` now, and the only
route in the application that authenticates without anybody signing in goes through the same door as
a login. It failed silently because an empty display name is a legal display name.

**A wildcard cannot have a hole in it, and that is why there is a second list.** RocketChat took the
first diagram sent to it and answered `400 error-invalid-file-type`: `image/svg+xml` is in its stock
`FileUpload_MediaTypeBlackList`, because an SVG is a document that can carry script. The chat
composer said `accepts: ["image/*", …]`, which matches SVG by construction, and a diagram offers SVG
first — so the negotiation was correct and the destination was described wrongly.

`negotiateExport` therefore takes `rejects` as well, and a rejection beats a wildcard. Enumerating the
raster types instead would have been a hardcoded guess that is wrong on any instance configured
differently, so the composer **asks the server**: `FileUpload_MediaTypeWhiteList` and `…BlackList` are
public settings, the mirror already stores `Message_AllowEditing` and `Site_Url` on the server
container the same way, and `readUploadPolicy` reads them back. An instance that has been configured
to accept SVGs gets SVGs.

Two conventions had to be kept apart there. **The two empty lists mean opposite things** upstream — an
empty whitelist allows everything, an empty blacklist denies nothing — and an empty whitelist is
still not a reason to post an `.ics` into a room, so the server's list narrows the composer's own
intent and never widens it. And **the record of having asked is the array, not its contents**: an
empty `deny` is a server that really has no blacklist, while a missing one is a server nobody has
asked, and only the second gets the stock default. Collapsing those would have let this plugin
override a server's own answer with a guess.

The database column `export_job.format` is `mime_type`, folded into the baseline migration.

**What this does not do.** There is still no user-facing "Export" action on a container, which
`Note.md` §5.2 names — the two composers remain the only callers. There is no workflow node and no
agent operation. And `exportFormats` cannot be checked where the other manifest rules are, because it
is a function in a browser bundle rather than a field in `plugin.json`; the export page checks it
instead, and fails the job naming the type and the format.
