# 0020 — An embedded container is a child of the section it is written under

- **Status:** superseded by [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-14

## Context

ADR 0011 made a document's headings into `document.section` containers, derived from the markdown and
reconciled on every settle. It said what a section _is_ and stopped short of saying what a section
_holds_. The type registry answered the second question at the time — `document.section` is declared
`contains: ["*"]`, commented "what a section holds is what is written under its heading, which is
anything a document holds — a table, a file, another document" — and nothing ever put anything there.

So a document with two tables under its second heading produced this: four section rows, and two
`table` rows still parented to the document, beside the sections rather than inside them. The tree
disagreed with the page in three visible ways.

- **The section had no children**, though the page plainly showed two tables under that heading.
- **The tables sorted anywhere.** `reconcileSectionLevel` assigned the level's keys with
  `betweenMany(null, null, sections.length)`, counting sections only, while the tables kept the keys
  they were created with. Both sequences start at `a0`, so a table and a section shared a key and the
  tie went to whichever id sorted first — one table above the heading it sits under, the other below.
- **Nothing else could act on it.** "Drag this section somewhere" and "export this section" mean the
  heading and what is written under it; with the tables outside, both silently meant less than that.

## Decision

**The section a container's embed is written under is the section that holds it in the tree**, and
the projection places it there on the same settle that derives the sections themselves.

- **Only a rendered embed places anything.** `mode=link` is a badge that mounts nothing (§3.3), so it
  says where a container is _mentioned_, not where it lives.
- **Only what is already inside this document may be re-homed.** An embed is a reference: a table
  kept in a folder and shown on this page belongs to that folder. The projection collects the
  containers that already sit under the document or under one of its sections and will move nothing
  else, however many pages embed it. Being embedded decides _where inside this document_ a container
  sits, never _whether_ it belongs to it.
- **The first embed wins**, as it does for `container_reference`: a container embedded twice is one
  row and cannot be in two places.
- **One order per level, and it is the document's.** Sections and embedded containers are ordered
  together by their position in the source, and the level's keys are rewritten across the merged
  list. A heading and a table under it are siblings, so the page decides which comes first.
- **A child the text does not mention keeps its place after the ones it does.** A table whose embed
  was deleted, or a mail attachment that was never embedded, has nothing in the source saying where
  it goes — but it must not share a key with something the source placed.

## Consequences

**The tree now says what the page says.** A section has the children it appears to have, and the
sidebar's order is the reading order. Everything ADR 0011 bought per section — drag, embed, link,
export, ACL, a tab — now covers the content under the heading rather than the prose alone.

**Moving a heading moves its content.** Rewriting `## A` above `## B` re-homes the tables under them,
because their embeds moved with the text. That is the point, and it is also the largest behavioural
change here: a burst of typing can now produce `moved` events for containers the typist never
touched.

**Deleting a heading still does not delete a table.** ADR 0011's rescue is unchanged and now matters
more, because there is more under a section to rescue: non-section children of a dead section are
reparented to where the section was, not deleted.

**A mail message is a document too.** `mail-message` declares the same `document@1` schema, so a
mirrored message with headings gets sections and its embedded parts are placed under them. Its
attachments are not embedded in the body and are therefore strays, which sort after the sections and
are otherwise left alone.

**To reverse it**, stop passing the embed offsets into `reconcileSectionLevel` and key the sections
alone again. The rows keep their ids; a later settle would flatten the tables back to the document.
