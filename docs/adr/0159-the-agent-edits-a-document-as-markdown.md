# 0159 — The agent edits a document as markdown, and a document has no references

- **Status:** accepted; **§4 (a document has no references) superseded by
  [ADR 0176](0176-a-document-makes-references-again.md)** — the badge is back in a page, and so is the
  shift-drop that makes one. Everything else here stands.
- **Date:** 2026-09-15
- **Follows:** [ADR 0036](0036-a-containers-text-is-its-plugins-answer.md) — `read_container` is the text
  projection; [ADR 0012](0012-one-drag-many-drop-targets.md) and
  [ADR 0025](0025-an-unsent-message-is-a-container.md) — references in messages
- **Changes:** what a document offers of `!embed[…]{mode=link}` (Note.md §7.1)

## Context

Asked to change the embed mode of an embed in an existing document, the agent reasoned:
"I should preserve the existing document structure and just change the embed mode. But I can't see
the embed syntax in the read output."

That was an accurate description of the tools it had.

- **`read_container` returns the plain-text projection.** For a document, `toPlainText` removes all
  markup: heading markers, link targets, list markers, code fences, and every embed. That is the right
  input for search and summaries, but a model cannot edit from it.
- **`edit_container` only had `content` (replace the whole body) and `append`.** To change one line,
  the model had to send back the whole page, rebuilt from the text that had lost its markup. Every
  embed, table and link it had not seen would be deleted by the edit meant to change one of them.
- **The whole-body write deleted every character and inserted the new body.** Collaborators' carets
  and undo anchors went with it. The CRDT log grew by the size of the page on every save, and the
  projection re-derived every section and code block as if the page were new.

Separately, the user reported that reference embeds (`{mode=link}`, drawn as a badge) did not work in
documents. They asked for them to be removed there, and for the agent not to create them.

## Decision

1. **Two new operations** (`agent/operations/documents.ts`). They apply to every `document@1` type.
   - **`read_document`** (🟢) returns the markdown source exactly as stored, with line numbers. It also
     lists the headings as an outline and every embed with the title and type of the container it
     points at. Long documents are paged by line, and a line is never cut in half.
   - **`edit_document`** (🔵) takes a list of `{ find, replace, all? }`. Each `find` must match the
     source exactly, and exactly once unless `all` is set. The edits apply in order. If any edit does
     not match, nothing is changed, and the error says which edit failed and why: the model copied the
     line numbers, the whitespace differs, or the text came from `read_container`. On success it
     returns the changed lines as they now read.
2. **Edits are splices, not rewrites.** `ContentWriter.edit` plans the edits against the text inside the
   document's lock and applies each one as a delete plus an insert in place. `ContentWriter.apply` in
   replace mode now writes only the part that differs, keeping the common prefix and suffix.
   Positions are UTF-16 code units, which is what `LoroText` takes. A splice is never placed inside a
   surrogate pair.
3. **The old doors point at the new ones.** `read_container` marks a markdown body as plain text and
   names `read_document`. `edit_container` says `content` rewrites the whole body. The system prompt
   says to change part of a document with `read_document` and `edit_document`, and never to rebuild a
   document from `read_container`.
4. **A document has no references.**
   - The document plugin's editor has no `/reference` command. Shift no longer changes what a drop
     writes. An embed that would contain its own page is refused with a toast instead of being
     downgraded to a reference.
   - This is the `references: false` option on the shared editor gestures. A mail reply, a chat draft
     and a table cell keep the default.
   - References already stored in documents are not rewritten. The page draws them as a plain link
     labelled with the container's title, which opens the container (`lib/references.ts`).
   - Agent writes into a `document` turn `{mode=link}` into `[title](/c/<id>)`. `edit_document` refuses
     an edit that would introduce a reference. The prompt keeps chips for chat answers only.

## Consequences

- The agent can change one line of a long page without seeing, and so without deleting, the rest of it.
- A whole-body rewrite that changed one paragraph now keeps every other paragraph's identity.
- Nothing is lost by the reference removal: stored references still render and still open their
  container, as a link.
- The e2e specs that dropped with shift, relied on a self-embed downgrading, or used `/reference` in a
  document now assert the new behaviour.
- `document.section` is still not a door into its slice of the source: `read_document` on a section
  refuses, because a section's content is not `document@1`. `docs/agent/operations.md` said it was; that
  line is corrected.
