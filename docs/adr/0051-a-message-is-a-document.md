# 0051 — A chat's messages are written into documents

- **Status:** superseded by [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-20

## Context

A chat has been a container since ADR 0009 and its messages have been rows in `chat_message`, which
§3.2 records as the one deliberate exception to "content lives in a Loro document". That reasoning
holds and is not revisited here: the agent is the sole author of an answer, a turn lands whole or not
at all, and the branching a transcript needs is a pointer flip rather than a text merge.

What it left is a gap nobody planned. A message — the question as much as the answer — was the one
thing in the product that could not be **pointed at**. It had no row in the tree, so it could not be
filed beside the work it was about; no id, so nothing could link to or embed it; no drag, so getting
an answer out of a conversation meant selecting text and pasting it somewhere, which produces a copy
with no relationship to anything.

Every other artefact in Note is a container, and the tree is how people find what exists. A
conversation showing as a single leaf is the complaint ADR 0011 answered for documents: the platform
could not see inside its own content.

Two constraints narrowed this:

- **The transcript is a tree, and the conversation is a path through it** (§8.1). Editing a prompt
  hangs a sibling; the `< 1/2 >` switcher walks them. Whatever lands in the sidebar has to survive
  somebody switching branches.
- **A message is a record of what was said.** ADR 0012 already refuses to put an embed in one, because
  an embed changes after the fact. Nothing here may rewrite history.

## Options

1. **Messages become containers with a CRDT each, replacing the SQL rows.** Overturns ADR 0009 for no
   gain: nothing about a message is concurrently edited, and it puts a merge algorithm in charge of
   text with exactly one author. Streaming, versions and forks would all have to be rebuilt on top of
   documents that are not designed for them.

2. **A derived container type of the chat's own** — `chat.message`, holding no content, projected from
   the active path like `document.section`. This was built first and is what this record originally
   described. It gives a row, an id and a link, and it does it with a type that exists nowhere else in
   the product: its own core view, its own search rule, its own text-projection branch, and a drag
   that behaves unlike every other row because the type may not be placed. The tree gains rows that
   look like containers and are not quite containers.

3. **Each settled message written into an ordinary `document` container under its chat.** The row stays
   the transcript; the document is the artefact. Nothing in the shell learns a new type: it is opened,
   linked, embedded, dragged, searched, exported and annotated by the code that already does all of
   that for a page.

4. **A "save as document" action.** A copy, made by hand, with nothing linking it back — and it leaves
   the tree exactly as blind as before.

## Decision

**Option 3.** When a message settles, the server writes it into a `document` container under its chat
and records that container's id on the `chat_message` row.

- **Both halves of a turn.** The question is as worth pointing at as the answer, and a conversation
  reads in the tree as what was said.
- **Ordinary documents, deliberately.** No new type, no core view, no special case in search, drag,
  export or the agent's tools. Dropping one on a folder _moves_ it there like any other page; embedding
  one in a document works because it is a document.
- **Titled by what is in it** — a heading the message gave itself, else its first line, else the
  columns of the table it consists of. Titling an answer after its question was tried and is wrong
  here: the question is a document too, sitting directly above it, so every turn read as the same
  sentence twice. Tables are cut out before the first line is taken, because the pipes stop existing
  the moment the page is imported and a document called `| Name | Diameter |` would be named after
  syntax that is no longer in it.
- **A question and an answer are told apart by their icon** (`message-square`, `sparkles`) and by
  nothing else, because nothing else about them differs.
- **Settled, not in flight.** A node is written when a turn starts and updated at every round
  (ADR 0049). The document is written once the turn is over; an `error` or `aborted` turn still gets
  one if it said anything.
- **Created once, never rewritten and never deleted.** The `container_id` on the row is the record that
  a message has been written, and the projection skips it thereafter — including when a prompt is
  edited into a new version or the conversation switches branches.

### What the conversation renders is the page

The transcript draws the **document**, not the row it was written from, read for a whole conversation
in one `getContents`. The two start identical and come apart the moment anything happens to the page,
and the case that forced the decision is the table: a model answers "compare these three" with pipe
syntax, which is an _import format_ in this product (ADR 0001) and not a table at all. The message is a
document, so the same conversion a document gets applies — `table.fromCells`, a real `table` container
inside the message, and an embed where the pipes were.

The conversion runs in the window that **asked the question**, right after the turn settles
(`state/message-tables.ts`), and never in the others: two of them replacing the same range of one
`LoroText` would make two tables and a merge nobody can read. If that window is gone before the answer
lands, the document plugin's own importer picks the table up the next time anybody opens the message,
which is the same path a table pasted into a page has always taken.

### The row is the transcript; the document is the artefact

`chat_message` remains the authority for what was said: it is what the conversation renders from, what
a version switch walks and what a fork copies. The document is a **one-way mirror** of a single
message, the same shape §3.2 already permits for a mirrored mail or chat message — written once,
never reconciled again. Editing the document does not rewrite history, and history does not overwrite
the edit.

That is the honest trade. The alternative — keeping the two in step — would mean either a live
projection that silently discards somebody's edit, or making the document the authority and rebuilding
streaming, versions and forks on top of it.

## Consequences

**Everything a document does, a message now does.** A row in the tree, a tab, a link, an embed, a
backlink, a place in search, an export, sections derived from its own headings, and an ACL inherited
from the conversation. None of it needed new mechanism, which is the argument for this option over the
one it replaced.

**A retried turn leaves its documents behind.** They sit under the chat as what was said at the time.
Deleting them automatically was considered and rejected: by then a document may have been filed,
annotated or embedded somewhere, and no projection should be able to delete somebody's work because
they pressed "ask again". They are deleted by hand, like anything else.

**A chat's children are documents, so a chat now contains documents** (`contains: ["document"]`),
which also means a page may be filed inside a conversation by hand. That is the right answer for notes
taken about one.

**A conversation is findable twice** — once as the chat, whose text projection joins every node, and
once per message document. Sections are excluded from search for exactly this reason (ADR 0011) and
these are not, because they are not slices of their parent's text: they are the only copy of a message
that search can reach at the granularity somebody actually wants to find.

**Old conversations need a backfill.** The projection runs when a message settles, so chats that
predate it have no documents until `npm run chat:backfill` writes them. It is idempotent — a message
with a `container_id` is skipped.

**To reverse it**, stop calling the projection and delete the documents; the transcript is untouched,
because it was never the copy.
