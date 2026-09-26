# 0159 — The agent reads a document as its markdown source and changes it in place

- **Status:** accepted
- **Date:** 2026-09-15
- **Revised:** 2026-09-16
- **Related:** [0036](0036-a-containers-text-is-its-plugins-answer.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0176](0176-a-reference-to-a-container-is-a-badge-however-written.md), [0001](0001-a-document-is-markdown-source-in-one-dialect.md), [0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md)

## Context

Asked to change the mode of an embed in an existing document, the agent reasoned: "I should preserve
the existing document structure and just change the embed mode. But I can't see the embed syntax in
the read output." That was an accurate description of its tools.

- **`read_container` returns the plain-text projection** ([0036](0036-a-containers-text-is-its-plugins-answer.md)). For a document,
  `toPlainText` removes all markup — heading markers, link targets, list markers, code fences and every
  embed. Right for search and summaries; a model cannot edit from it.
- **`edit_container` offered only `content` (replace the whole body) and `append`.** To change one
  line the model had to send back the whole page, rebuilt from text that had lost its markup, so every
  embed, table and link it had not seen was deleted by the edit meant to change one of them.
- **A whole-body write deleted every character and inserted the new body.** Collaborators' carets and
  undo anchors went with it, the CRDT log grew by the size of the page on every save, and the
  projection re-derived every section and code block as if the page were new.

## Decision

1. **Two operations** (`server/src/agent/operations/documents.ts`), for every type whose content is
   `document@1` — a document, a mail or chat draft, a mirrored message (where `edit` is refused anyway).
   Any other type is refused with a sentence naming the door that fits it.
   - **`read_document`** (🟢 read) returns the markdown source exactly as stored, with line numbers,
     an outline of the headings, and every embed with the title and type of the container it points
     at. Long documents are paged by line (`fromLine`, `toLine`); a line is never cut in half.
   - **`edit_document`** (🔵 write) takes up to 50 `{ find, replace, all? }`. Each `find` must match
     the source exactly, and exactly once unless `all` is set; edits apply in order. **If any edit
     does not match, nothing changes**, and the error says which edit failed and the likely reason: line
     numbers copied in, whitespace differing, or text taken from `read_container`. On success it
     returns the changed lines as they now read.
2. **Edits are splices, not rewrites** (`server/src/containers/text-edits.ts`). `ContentWriter.edit`
   plans the edits against the text inside the document's lock and applies each as a delete plus an
   insert in place. `ContentWriter.apply` in replace mode writes only what differs, keeping the common
   prefix and suffix. Positions are UTF-16 code units, which `LoroText` takes, and a splice is never
   placed inside a surrogate pair — Loro refuses the position.
3. **The old doors point at the new ones.** `read_container` marks a markdown body as plain text and
   names `read_document`; `edit_container` says `content` rewrites the whole body; the system prompt
   says to change part of a document with `read_document` and `edit_document`, and never to rebuild one
   from `read_container`.

What the agent may write into a document — including reference chips — is [0176](0176-a-reference-to-a-container-is-a-badge-however-written.md).

## Consequences

- The agent can change one line of a long page without seeing, and so without deleting, the rest.
- A whole-body rewrite that changes one paragraph keeps every other paragraph's identity, carets and
  undo anchors, and grows the log by the change rather than the page — the rule in `CLAUDE.md` §3 that
  bytes ever replaced are the unbounded term.
- A `document.section` is not a door into its slice of the source: its content is not `document@1`, so
  `read_document` refuses it. `docs/agent/operations.md` said otherwise and was corrected.

## History

- 2026-09-15 — `read_document`, `edit_document` and splice writes; the same record also removed
  references from documents.
- 2026-09-16 — The reference removal was reversed and moved to [0176](0176-a-reference-to-a-container-is-a-badge-however-written.md); this record keeps only
  the editing half.
