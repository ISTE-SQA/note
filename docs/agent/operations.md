# Every operation in the product, per container type

> **What this describes.** What the assistant can do, as it is built — the design is
> [ADR 0035](../adr/0035-what-the-agent-may-do.md) (risk classes, modes, approval) and
> [ADR 0036](../adr/0036-a-containers-text-is-its-plugins-answer.md) (text projections), and both
> shipped on 2026-08-19. [`audit.md`](audit.md) is the record of what came before, and §9 is the
> difference between the two.
>
> This file is the answer to "what is this action, exactly, and what happens if the assistant does
> it". Every operation in the product appears once, with what it actually touches. **It is the file to
> update when a plugin gains an action**, and `packages/server/test/manifests.test.ts` fails if one
> ships without a class.

---

## 1. How to read a class

Four classes. Each operation has exactly one, declared by whoever owns it.

| Class          | In **auto** mode | In **ask** mode | Meaning                                                                              |
| -------------- | ---------------- | --------------- | ------------------------------------------------------------------------------------ |
| 🟢 **read**    | runs             | runs            | Reads inside your permissions. Changes nothing, anywhere.                            |
| 🔵 **write**   | runs             | **asks**        | Creates or changes your own content. Recoverable.                                    |
| 🟡 **confirm** | **asks**         | **asks**        | Always stops, in every mode. Cannot be auto-approved and cannot be "stop asking"-ed. |
| 🔴 **never**   | —                | —               | Not offered to the assistant at all. No dialog, no path, no argument.                |

Three things are true of all four:

1. **A class is about intent, not authority.** The assistant acts as you and goes through the same
   permission check as a click would (ADR 0009). Approving something you are not allowed to do still
   fails. The class only decides whether you are asked _first_.
2. **A class can rise for one call, never fall.** Moving a container you made is 🔵; moving one
   somebody else made is 🟡. The escalations are listed per operation below.
3. **Reject is an answer, not a crash.** A declined call comes back to the model as "the user declined
   this", it says so, and the conversation continues.

### The rule about the outside world

> **The assistant may pull from a system you have already connected. It may never push to one.**

- **Pull** — fetch a wiki page, check a folder for new mail, load one more page of a room's history.
  These fill _your_ tree with more of what is already mirroring. 🔵 when bounded, 🟡 when not.
- **Push** — send, post, react, edit-upstream, invite, mark-read-upstream. 🔴, always, in every mode.
  Drafts are not push: a draft is a container in your tree and nobody sees it.
- **A bound you can ask for repeatedly is not a bound.** A turn has a budget of **8 bounded pulls**;
  the ninth becomes 🟡 and says why.

---

## 2. Operations every container has

These are the platform's own and apply to every type unless a section below says otherwise.

### Reading — all 🟢

| Operation           | What it does                                                                                                                    | Notes                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `search_containers` | Full-text over everything you can read. Filters: words, type, subtree, **date range**, paging.                                  | Never reaches outside; it reads the local index only.       |
| `list_children`     | What is directly inside a container, or a subtree to depth 4. With no id, the **roots** — including every root shared with you. | Bounded: 100 per level, 300 nodes per walk.                 |
| `read_container`    | The container's text (§3 of each section says what that is per type).                                                           | Truncated at 20 000 characters, and says when it truncated. |
| `container_info`    | Type, id, last change, **path from the root**, what it embeds, and what embeds it.                                              |                                                             |

### Changing — 🔵 unless escalated

| Operation           | What it does                                                                                                                  | Escalates to 🟡 when                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `create_container`  | Makes a container of a given type under a given parent, filling its content and configuration from that type's `agentSchema`. | the parent is a mirror-owned container (§5–§7)                                                         |
| `edit_container`    | Rewrites or appends the markdown body, and/or patches configuration fields the type's `agentSchema.edit` allows.              | never — but `replace` on a container it did not write is reported in the approval body as an overwrite |
| `rename_container`  | Changes the title, and nothing else.                                                                                          | the container was not created by the assistant in this conversation                                    |
| `move_container`    | Reparents, or reorders among siblings. Containment rules still apply — a table cannot leave a document.                       | the container was not created by the assistant in this conversation                                    |
| `copy_container`    | Duplicates a container. Shallow: a copy of a folder is an empty folder. Only for types marked `copyable`.                     | never                                                                                                  |
| `link_container`    | Files a **link** to a container somewhere else. Does not move it; the original stays.                                         | never                                                                                                  |
| `restore_container` | Brings a container back out of the trash.                                                                                     | never                                                                                                  |
| `invoke_capability` | Calls a plugin capability by name.                                                                                            | per capability — see the per-type tables                                                               |
| `run_action`        | Runs one of a container type's own actions.                                                                                   | per action — see the per-type tables                                                                   |

### Always asking — 🟡

| Operation          | What it does                                                                        | Why it always asks                                                                                                      |
| ------------------ | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `delete_container` | Moves to the trash, with everything under it. Recoverable with `restore_container`. | It takes a subtree out of view in one call, and what is under something is not always what you remember being under it. |

### Never — 🔴

| Operation                                                                                   | Why                                                                                                |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Sharing, and any change to permissions                                                      | Who may see something is yours to decide. Stated in the system prompt as well as enforced.         |
| Reading or writing container secrets                                                        | No client can read them at all (ADR 0010); the assistant is a client.                              |
| Installing, upgrading, enabling, disabling or configuring a plugin; issuing a service token | Administration, and it changes what everyone in the deployment gets.                               |
| Purging the trash                                                                           | Not recoverable.                                                                                   |
| Uploading or replacing blob bytes directly                                                  | Bytes come in through a plugin's own capability (`file.create`), which knows what to do with them. |
| Anything that pushes to an external system                                                  | §1's rule. Enumerated per plugin below.                                                            |

---

## 3. The platform's own types

### `directory` — a folder

Pure structure (`structural: true`): no view of its own, clicking one in the sidebar expands it. Holds
anything.

- **Text:** its listing — the titles and types of what is inside it. A folder's content _is_ its
  children, and reading one returns them rather than "no text".
- **Assistant may create:** yes.

| Operation             | Class | What it does                                                                                                                       |
| --------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------- |
| the platform set (§2) | as §2 |                                                                                                                                    |
| `delete_container`    | 🟡    | Trashes the folder **and everything in it**. The approval body names how many containers that is.                                  |
| `copy_container`      | —     | Not offered: directories are `copyable: false`, because a copy is shallow and an empty folder named after a full one helps nobody. |

### `chat` — a conversation with the assistant

A container like any other (ADR 0009): sidebar row, ACL, URL, place in search. Messages are SQL rows
in a tree, not a CRDT.

- **Text:** every message of every version, including branches nobody is looking at any more.
- **Assistant may create:** yes — though a second empty chat is rarely what anybody wanted.

| Operation                                      | Class | What it does                                                                                           |
| ---------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------ |
| `read_container`                               | 🟢    | Reads a _different_ conversation's transcript. The current one is already in context.                  |
| `copy_container`                               | —     | Not offered. A transcript is a record of what was said; a copy is a record of nothing.                 |
| forking, switching versions, editing a message | 🔴    | The conversation's own shape is yours. The assistant writes answers into it and does not rearrange it. |

### `document` — a markdown page

The one layout the platform reads and writes itself (`document@1`, ADR 0001).

- **Text:** the markdown source, verbatim.
- **Assistant may create:** yes, with content.

| Operation                    | Class | What it does                                                                                                                                         |
| ---------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edit_container` (`append`)  | 🔵    | Adds markdown at the end.                                                                                                                            |
| `edit_container` (`replace`) | 🔵    | Rewrites the whole body. In ask mode the approval shows the character counts both ways; in auto mode it just happens, which is what auto mode means. |

### `document.section` — a heading and what is under it

Derived from the document's headings on every settle (ADR 0011), not stored separately.

- **Text:** the slice of its document under that heading.
- **Assistant may create:** no — writing a heading into the document is how a section comes to exist.

| Operation          | Class   | What it does                                                                        |
| ------------------ | ------- | ----------------------------------------------------------------------------------- |
| `read_container`   | 🟢      | The section's own slice, which is how the assistant quotes one part of a long page. |
| `move_container`   | 🔵 / 🟡 | Moving a section moves its text inside the document. Escalates like any other move. |
| `delete_container` | 🟡      | Removes the heading and its text from the document.                                 |
| `rename_container` | 🔵 / 🟡 | Rewrites the heading line.                                                          |

### `link` — a second name for something

Made by dropping, never by asking. Has no content of its own and is never indexed.

- **Text:** none. `read_container` follows it and says it did.
- **Assistant may create:** through `link_container`, not through `create_container`.

---

## 4. Content plugins

### `file` — bytes with a viewer

- **Text:** the extracted text — a PDF's pages, an image's OCR — from the platform's own extraction.
  Not the plugin's; the platform holds the blob.
- **Assistant may create:** **no longer directly.** `create_container` for a `file` used to produce a
  container with no bytes. It goes through `file.create` instead, which needs bytes to exist.

| Operation                             | Class | What it does                                                                                                                                                                      |
| ------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `file.create` (capability)            | 🔵    | Creates a file container from bytes, in a given parent. The assistant can only pass bytes it produced itself — text, CSV, markdown it generated. It has nothing to upload _from_. |
| `read_container`                      | 🟢    | The extracted text, **regardless of the safe/unsafe flag** — extraction already happened at index time and reading text runs no interpreter.                                      |
| marking a file safe, "show it anyway" | 🔴    | Vouching for a file is a person saying they trust it.                                                                                                                             |
| downloading the bytes                 | 🔴    | The assistant has no use for bytes it cannot interpret, and a download tool is a data-exfiltration shape with no compensating benefit.                                            |

### `excalidraw` — a drawing

Content is an id-keyed CRDT map of elements (`excalidraw@1`, ADR 0015).

- **Text:** _(pending — the drawing plugin has no service yet, ADR 0036.)_ Until it has one, its title.
  Planned: the text elements in reading order, plus a line naming each embedded container.
- **Assistant may create:** an empty drawing, yes. Filling one is not offered — a scene is geometry
  and the assistant has no way to mean anything by a coordinate.

### `table` — a grid whose cells are containers

Content is `table@1`; a cell is a text container of its own.

- **Text:** _(pending a service, ADR 0036.)_ Planned: the grid as pipe-separated rows.
- **Assistant may create:** yes, through the capability rather than empty.

| Operation                      | Class | What it does                                                                                                                                                            |
| ------------------------------ | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `table.fromCells` (capability) | 🔵    | Creates a table from a rectangle of strings, inside a document, a mail draft or a chat draft. This is how the assistant turns an answer into a table you can then edit. |

---

## 5. Mail

Everything here is mirrored from an IMAP account you configured. The tree is
account → folder → thread → message, with drafts alongside.

**The line, for this plugin:** the assistant reads your mail, writes drafts, and cannot make anything
leave the building — including a read receipt.

### `mail-account`

- **Text:** the account's own description — address, host, folder count. Never the password.
- **Assistant may create:** no (`requiresConfiguration`: it needs a host and a credential from you).

| Operation                        | Class | What it does                                                                                                                                                          |
| -------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refresh` (action)               | 🔵    | Asks the server whether anything new arrived, and mirrors what has. Counts against the turn's pull budget. The service already does this every 60 seconds on its own. |
| reading or writing `password`    | 🔴    | It is a container secret. No client sees it (ADR 0010).                                                                                                               |
| changing the host, port, address | 🔴    | Reconfiguring an account is administration of a credentialed connection.                                                                                              |

### `mail-folder`

- **Text:** the listing — who wrote, when, the subject.
- **Assistant may create:** no. Folders arrive by mirroring.

| Operation                                | Class | What it does                                                                      |
| ---------------------------------------- | ----- | --------------------------------------------------------------------------------- |
| `list_children`                          | 🟢    | Pages the folder. A folder with 40 000 mails lists a window, not the whole thing. |
| `create_container` (a `mail-draft` here) | 🔵    | Starts a new draft in this folder.                                                |

### `mail-thread`, `mail-message`

- **Text:** the message body as markdown — the mirror stores it that way, so it needs no plugin round
  trip. **This is the biggest single change from today**, where a mail body is invisible to the
  assistant (§9).
- **Assistant may create:** no. A message exists because it arrived.

| Operation             | Class | What it does                                                                                                                                                                                                              |
| --------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_container`      | 🟢    | The body. On a thread, every message in order.                                                                                                                                                                            |
| `rename_container`    | 🟡    | Changes the subject **shown here**, not on the server. Always asks, because it makes a local copy disagree with the original.                                                                                             |
| `move_container`      | 🟡    | Files it elsewhere in your tree. Does not move it on the server.                                                                                                                                                          |
| `delete_container`    | 🟡    | Trashes the local copy. Does **not** delete it from the mailbox, and a mailbox that resets its `UIDVALIDITY` re-reads and brings it back.                                                                                 |
| `read` (action)       | 🔴    | Marks the message **seen on the IMAP server**. A push wearing a read's name. No assistant task needs it, and "forty mails marked read while looking something up" is invisible until you go looking for one you remember. |
| `loadImages` (action) | 🔴    | Fetches the message's remote images from whatever hosts the sender named — servers you never connected to, each of which learns the mail was opened. The one fetch in the product that is a signal to a stranger.         |
| attachments           | 🟢    | They are `file` containers under the message; read as files, subject to the same safe/unsafe rules.                                                                                                                       |

### `mail-draft` — an unsent mail

- **Text:** the draft body as markdown.
- **Assistant may create:** **yes.** This is the drafting half of §8's promise.

| Operation                                    | Class | What it does                                                                                                                                                          |
| -------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_container`                           | 🔵    | Makes a draft with a subject and a body — and, through `agentSchema`, **recipients**, which is new: today the assistant can write a draft that has no addressee (§9). |
| `edit_container`                             | 🔵    | Rewrites or appends the body; patches subject and recipients.                                                                                                         |
| `send` (action)                              | 🔴    | Puts the message on the SMTP server. The single hardest limit in the product. There is no dialog, no mode and no argument that reaches it — a person presses send.    |
| `sendInvitation` / `contacts.sendInvitation` | 🔴    | Mails an iMIP invitation. Same rule; the fact that a calendar asked for it changes nothing.                                                                           |
| `contacts.search` (capability)               | 🟢    | Who this account has corresponded with, from what is mirrored. A local read of your own mail — it contacts nobody.                                                    |

---

## 6. RocketChat

server → group → channel → message, plus a `people` branch. Same shape as mail and the same line.

### `rocketchat-server`

- **Text:** the server's description — URL, the channels mirrored.
- **Assistant may create:** no (`requiresConfiguration`).

| Operation                           | Class | What it does                                                                                                                    |
| ----------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------- |
| reading/writing `password`, `token` | 🔴    | Container secrets.                                                                                                              |
| `contacts.search` (capability)      | 🟢    | People on this server by name or handle. Reads what is mirrored locally.                                                        |
| `rocketchat.startDirectMessage`     | 🔴    | **Creates a conversation upstream** if one does not exist — visible to the other person as you starting a chat with them. Push. |

### `rocketchat-channel` — a room

- **Text:** the messages mirrored so far, in order, with authors.
- **Assistant may create:** no.

| Operation                          | Class | What it does                                                                                                                                                                                            |
| ---------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_container` / `list_children` | 🟢    | The room as mirrored. Nothing reaches the server.                                                                                                                                                       |
| `refresh` (action)                 | 🔵    | Checks for new messages. Bounded, counts against the pull budget.                                                                                                                                       |
| `history` (action)                 | 🔵    | Loads **one more page** of older messages — the same paging your scroll does. Bounded per call and against the turn's budget; the 9th pull in a turn escalates to 🟡.                                   |
| `fetchAll` (action)                | 🟡    | Reads the room back to its **first message**, page after page. Always asks, in both modes: its manifest already carries the sentence to ask with, and it is a sustained load on somebody else's server. |
| `stopFetching` (action)            | 🔵    | Ends a fetch in progress. Safe by construction — it only ever does less.                                                                                                                                |
| `read` (action)                    | 🔴    | Tells the server you have read the room. Push.                                                                                                                                                          |
| `send` (action)                    | 🔴    | Posts a message.                                                                                                                                                                                        |
| `react` (action)                   | 🔴    | Puts an emoji on somebody's message, under your name, visible to the room. Small, public, and not the assistant's to do.                                                                                |
| `edit` (action)                    | 🔴    | Rewrites a message already posted, upstream.                                                                                                                                                            |

### `rocketchat-message`

- **Text:** the message body as markdown.

| Operation          | Class | What it does                                                                                                                                                                                                 |
| ------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `read_container`   | 🟢    | The body — new; today it is invisible (§9).                                                                                                                                                                  |
| `delete_container` | 🟡    | Removes the **local** copy. The message stays on the server. RocketChat's own retention deletes files and we deliberately do not (§7.7), so a local delete is a real loss of the only copy of an attachment. |

### `rocketchat-draft` — an unsent message

Same shape as `mail-draft`: the assistant creates and fills it, 🔵; `send` is 🔴.

### `rocketchat-user` — a person

- **Text:** their name, handle and status.
- Its only capability, `rocketchat.startDirectMessage`, is 🔴 (see the server section).

---

## 7. MediaWiki

A read-only mirror by design (ADR 0014). Nothing here writes upstream, so this plugin has no 🔴 push
operations at all — its whole risk is _how much_ it reads.

### `mediawiki-site`

- **Text:** the site's description and how many pages are listed.
- **Assistant may create:** no (`requiresConfiguration` — URL and possibly a bot password).

| Operation                  | Class | What it does                                                                                                                                                                                      |
| -------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refresh` (action)         | 🔵    | Re-reads the **page list** — ids and revisions, no text. Cheap. The service does it every five minutes anyway.                                                                                    |
| `fetchAllPages` (action)   | 🟡    | Mirrors the text of **every listed page**. This is the action §7.8's "mirrored locally for agent access" is about, and it is exactly the one that should be a decision rather than a side effect. |
| `fetchEverything` (action) | 🟡    | Every page's text **plus every picture they embed**. The most expensive single thing in the product.                                                                                              |
| `stopFetching` (action)    | 🔵    | Ends a fetch in progress.                                                                                                                                                                         |

### `mediawiki-page`

- **Text:** the page, translated to markdown at mirror time.
- **Assistant may create:** no. Pages arrive from the wiki.

| Operation        | Class | What it does                                                                                                                                                                                                    |
| ---------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_container` | 🟢    | The page — if it has been fetched.                                                                                                                                                                              |
| `page` (action)  | 🔵    | Fetches **this one page's** text. Bounded, one request, counts against the pull budget. This is the sensible middle: the assistant reads a wiki page it needs without anyone deciding to mirror the whole wiki. |
| `edit_container` | 🔴    | The mirror is one-way (ADR 0014). A local edit would be silently overwritten by the next pass, which is worse than refusing.                                                                                    |

---

## 8. Calendar and Literature

### `calendar` / `calendar-period`

- **Text:** the events inside, with their dates.
- **Assistant may create:** yes.

### `calendar-event`

Fields live in `container.config` (ADR 0021); the notes are a `document` child (ADR 0024).

- **Text:** _(pending a calendar service, ADR 0036.)_ Planned: title, when, where, and the notes page
  beneath it, composed through the platform.
- **Assistant may create:** yes — **with a start time**, which is new (§9).

| Operation                              | Class   | What it does                                                                                                                                                                                                                                                                                            |
| -------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_container`                     | 🔵      | Title, start, end, all-day, location, notes. **The `agentSchema` has no `invitees` field**, so this door cannot write a guest list at all.                                                                                                                                                              |
| `edit_container`                       | 🔵      | The same fields, changed.                                                                                                                                                                                                                                                                               |
| `calendar.createEvent` (capability)    | 🔵 / 🟡 | The plugin's own door, which mail uses when it finds an invitation. It **does** take `invitees` — so it is 🔵 without them and **🟡 with them**. Writing a guest list sends nothing (ADR 0029), but a list of people is the part of an appointment that turns into messages later, so you see it first. |
| `calendar.readInvitation` (capability) | 🟢      | Reads iCalendar text or finds a date in prose. Creates nothing, contacts nobody.                                                                                                                                                                                                                        |
| `contacts.sendInvitation`              | 🔴      | Delivery. Mail or chat, it makes no difference.                                                                                                                                                                                                                                                         |

### `literature-library` / `literature` — a paper

The record is `config`; the reading notes are a `document` child; the PDF is a `file` child.

- **Text:** _(via the literature service, which exists.)_ The record — authors, title, year, DOI,
  abstract — and the notes page under it.
- **Assistant may create:** yes.

| Operation                            | Class   | What it does                                                                                                                                                                                                                                                                                              |
| ------------------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_container`                   | 🔵      | A source with its fields filled, through `agentSchema`.                                                                                                                                                                                                                                                   |
| `literature.fromBibtex` (capability) | 🔵      | One source per BibTeX entry, from text the assistant already has — a `.bib` file in your tree, or a citation in a paper it just read. Contacts nobody.                                                                                                                                                    |
| `lookup` (action)                    | 🔵 / 🟡 | Resolves a **DOI, arXiv id or ISBN** against doi.org / arXiv / Open Library — 🔵, bounded, one request, against the pull budget. Given **a URL** instead it is 🟡: a URL the assistant chose is the "no internet search" line, and asking is the difference between resolving an identifier and browsing. |
| `fetchPdf` / `attachPdf` (action)    | 🟡      | Downloads the paper from a publisher and files it. Always asks: it fetches from a host nobody configured, through the URL guard of ADR 0034, and stores what comes back.                                                                                                                                  |

### `probe`

A test fixture. Its manifest says the assistant has no business creating one; that is now true —
`offered: false`, so it does not appear in `create_container` at all.

---

## 9. What changed on 2026-08-19

Ordered by how much it changes what you can ask for. The left column is what shipped until then,
documented in [`audit.md`](audit.md).

| Before                                                                                                      | Now                                                                                                          |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| A mail body, a wiki page and a chat message are **invisible** — the assistant sees only their titles        | It reads all of them                                                                                         |
| A draft has **no recipients** — `create_container` never writes configuration                               | It has recipients, a subject and a body                                                                      |
| A calendar event can be created **with no date**; a table with no cells; a literature record with no fields | All three are created complete, through `agentSchema` and the capabilities                                   |
| No plugin capability or action is reachable at all                                                          | They are reachable, each with a declared class                                                               |
| No rename, move, copy, link, delete                                                                         | All five, with move and rename escalating on containers the assistant did not make, and delete always asking |
| **Everything happens silently** — there is no approval path anywhere                                        | Two modes, and a 🟡 class that stops even in auto                                                            |
| `humanOnly` and `confirm` are declared and read by nobody                                                   | They are the two ends of the scale                                                                           |
| "No internet access"                                                                                        | "Pull from what you connected; never push", with a per-turn budget                                           |

**Three caveats on the right-hand column.** A `table` or a drawing is only readable where its
projection service is running (they need a token in `.env`, like the mirrors, and answer with their
titles without one). A capability whose only implementation is browser code is not reachable from the
assistant and reports that it is not — the ones with side effects worth classifying are service-side
anyway, because anything that reaches outside this deployment has to be. And the pull budget counts
_every_ call into a plugin's service, not only the ones that reach outside, because from the
platform's side there is no way to tell which do.

**Unchanged, and worth saying so:** the assistant still acts as you and can still reach nothing you
cannot. It still cannot send a mail or a chat message, in any mode, by any route. It still cannot
change permissions, read a secret, or administer a plugin. And every call it makes is still in the
transcript afterwards, now with its class beside it.
