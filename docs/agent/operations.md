# Every operation in the product, per container type

> **What this is.** The single reference for what the assistant can do: every operation, per container
> type, with what it touches and whether it may do it without asking. If a question starts "what
> happens if the assistant…", the answer is here.
>
> **It is the file to update when a plugin gains an action or a capability**, and
> `packages/server/test/manifests.test.ts` fails if one ships without a class.
>
> The reasoning behind the shape is [ADR 0035](../adr/0035-what-the-agent-may-do-and-where-it-is-asked.md) (risk classes,
> the two modes, approval) and [ADR 0036](../adr/0036-a-containers-text-is-its-plugins-answer.md) (how
> the server reads a container's text). The code is `packages/server/src/agent/operations/`.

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
2. **A class can rise for one call, never fall.** Moving a container the assistant made in this
   conversation is 🔵; moving one you made yourself is 🟡. The escalations are listed per operation below.
3. **Reject is an answer, not a crash.** A declined call comes back to the model as "the user declined
   this", it says so, and the conversation continues.

### What a yes covers (ADR 0035)

> **Saying yes to a container is saying yes to what goes in it, for the rest of that conversation.**

Approving "create a folder called “Trip”" is not answered again when the assistant puts the itinerary
in it, or edits the itinerary, or adds a packing list beside it. The conversation keeps the set of
containers it made — `agent_owned_container`, a row per (chat, person, container) — and a 🔵 call whose
**every** container argument is in that set runs without asking. The approval says so at the time:
"Yes also covers what the assistant puts inside it, in this conversation."

Four limits, and they are what makes it a subtree rather than a licence:

- **Every argument has to be inside.** `move_container` names two containers, so moving something the
  assistant made into a folder it did not make still asks. An argument that is simply left out
  counts as outside.
- **🟡 is never waved by it.** Delete is 🟡, so the assistant still asks before trashing the folder it
  made a minute ago. Agreeing that a thing should exist is not agreeing that it should stop existing.
- **Only what the assistant made.** A container you made yourself is never in the set, even when it
  sits inside one that is. Only containers a call actually **created** join it: `remember` adds the
  Memory document only the first time, and `mirror_upstream` adds a row only if it was not there before.
- **Nothing other people can read.** A 🔵 write into a container someone else owns, or one that carries
  grants — directly or through a folder above it — is 🟡 in every mode, and the question says "somewhere
  other people can read". Arguments that are only read (a copy's original, a link's target) do not count.

In a **shared chat** all of this is per person: the set, the "stop asking" answers and the mode. Somebody
else's yes does not wave your calls, and a chat switched to auto by one person is auto only for them
(the others are asked until they choose auto themselves). Their messages reach the model during your
turn as quoted text with their name, not as your instructions.

### The rule about the outside world

> **The assistant may pull from a system you have already connected. It may never push to one.**

- **Pull** — fetch a wiki page, check a folder for new mail, load one more page of a room's history.
  These fill _your_ tree with more of what is already mirroring. 🔵 when bounded, 🟡 when not.
- **Push** — send, post, react, edit-upstream, invite, mark-read-upstream. 🔴, always, in every mode.
  Drafts are not push: a draft is a container in your tree and nobody sees it.
- **One exception, and only in a chat:** an app's form on RocketChat (ADR 0231). `rocketchat.draftForm`
  with `presses` and `rocketchat.formSteps` run the app's command and press its controls — never the
  submit — after you approve, and the question names the command. A workflow cannot run them.
- **A bound you can ask for repeatedly is not a bound.** A turn has a budget of **8 bounded pulls**;
  the ninth becomes 🟡 and says why.

### How much one turn may do

Two bounds, and neither is about what the assistant is allowed to touch — they are about a turn
ending. A chat turn takes at most **24 tool rounds**, and at most **80 000 characters** of request,
whichever comes first; the size is the one that usually decides, because a single `read_container`
answers with up to 20 000. A turn that reaches either gets one last round with no tools and an
instruction to answer from what it has, so the failure is an answer that says what is missing rather
than a hang. Both are a click away at any point: **stop** keeps the partial answer, **answer now**
skips to the last round.

A **workflow's** agent step keeps its own, much smaller bound of four rounds (`workflows/runner.ts`).
The difference is a watcher: a chat turn streams every step to somebody who can stop it, and a graph
running at three in the morning has nobody.

---

## 2. Operations every container has

These are the platform's own and apply to every type unless a section below says otherwise.

### Reading — all 🟢

**`search_containers`** — full-text over everything you can read, and the only way the assistant finds
something it was not told about. Takes words (quoted phrases and `-exclusions` work, and the words may
be **empty** when the filters are the whole question), a list of types, a container to search inside,
four date bounds as ISO instants — `from` / `to` on when a thing last changed, `createdFrom` /
`createdTo` on when it was made — and `limit` (≤ 20) with `offset` (≤ 1000) for paging. It reads the
local index and nothing else — no request leaves the deployment, and a container you may not read is
not in the result, because the same permission walk that guards a click guards the query.

**The dates are the thing's own, not ours** (ADR 0184). For anything mirrored from somewhere else they
are the source's: a mail is dated when it was sent, a chat message when it was said, a wiki page when
it was last edited — not the afternoon a sync pass copied it here. So "what came in last week" is a
filter and not a reading exercise, and an import of nine years of chat does not answer it. Every hit
carries both dates, and so does every row of `list_children`; `container_info` says as much again for
one container, and names the day it was copied here only when that is a different fact.

**`list_children`** — what is directly inside a container, or a subtree down to `depth` 4. **Called
with no id it lists the roots**, which includes every root anybody has shared with you, so it is the
one call that shows the assistant the whole shape of your account. Bounded at 100 children per level
and 300 nodes per walk; a child you cannot read is skipped rather than reported.

**`read_container`** — the container's text. What "its text" means is decided by whoever owns the type
(ADR 0036): the platform answers for the four layouts it owns — a markdown document, a file's
extracted text, a chat transcript, and a folder's listing of what is inside it — and for everything
else it asks that plugin's own service. Each type's section below opens with a **Text:** line saying
exactly what comes back for it. Truncated at 20 000 characters, and the answer says both which kind of
source replied and whether it was cut.

**`read_document`** — a markdown body **as markdown** (ADR 0159): the source exactly as stored, markup
and embeds included, with line numbers, the headings as an outline and every embed named with the
title and type of what it points at. For every `document@1` type — a document, a mail or chat draft, a
mirrored message; anything else is refused with a pointer to `read_container`. Paged by line
(`fromLine`, `toLine`) within the same 20 000 characters, never cutting a line in half. It is the read
to edit from: `read_container` gives a document's _text_, which has lost the markup.

**`container_info`** — type, id, when it last changed, its **full path from the root**, the containers
it embeds and the containers that embed it. The path stops where your access stops, so it never names
a folder you cannot open.

**`read_skill`** — one page of instructions for doing a thing here: the order, the choice that is easy
to get wrong, and a worked example, written by whoever built the feature (ADR 0057). It reads no
container and nobody's data — the page is the same page for everybody — which is why it is the one
`read` here with no permission check behind it. What pages there are is listed in the system message,
one line each; the bodies are only sent when one is asked for. The platform declares its own in
`packages/server/src/agent/skills/platform.ts` and a plugin declares its own in its manifest's
`skills`.

A skill **teaches and does not permit**. Nothing in a body reaches the gate: the classes in this
document are what decide every call, and a page that claimed otherwise would be a second copy of a
fact that lives here.

### Changing — 🔵 unless escalated

**`create_container`** — makes a container of a given `type` under a given `parentId`, with a `title`
and a `fields` object carrying that type's own content and configuration. `fields` is filtered through
the type's `agentSchema.create`: three names are the platform's — `content` is markdown for types
whose body is markdown, `append` adds to it, `title` is the container's title — and **everything else
goes to the type's configuration**. A property the schema does not declare is **dropped, not
refused**, which is what makes `agentSchema` a way for a plugin to close a door rather than a
validator to argue with. A property the schema **does** declare whose value is not of the declared
kind is reported back by name — a lone string where a list was wanted is read as a list of one, and
anything less near-miss than that says so rather than vanishing. A type can be created only if it is
offered in the product, needs no configuration of its own to exist, and declares a create schema —
the platform's own types (`directory`, `chat`, `document`) need no schema, because the platform is
the one that would have written it. The operation's description lists every type this instance can
make, **where one may be put**, and its fields with the required ones marked; a placement the tree
does not allow is refused with the list of types that do take one.

> Escalates to 🟡 when the parent belongs to a **mirror** — a mail folder, a wiki site, a chat room.
> Those trees are somebody else's, kept in step by a plugin, and putting something into one is not the
> same as putting something in a folder you made.

**`edit_container`** — takes a `containerId` and the same `fields` object, and changes what it names:
`content` rewrites the markdown body, `append` adds to the end, and any other declared field patches
configuration. Configuration is **merged, not replaced**, so naming one field leaves the other eleven
alone rather than blanking them. It **never escalates**: an edit is bounded by what the type's
`agentSchema.edit` declares, and a container you can edit is one you could have edited by hand.

Two refusals are worth knowing about, because they come back to the model as sentences it can act on
rather than as failures. A field the schema does not declare is dropped, and if that leaves nothing to
change the call is refused with the list of fields the type does accept — or, for a type whose whole
content is a layout only its own editor writes, with the name of that layout and the suggestion to put
the information in a document instead, because "it accepts: nothing" is the sentence ADR 0057 was
written about. A field the schema marks required and the call omits is refused by name. When something
_was_ changed and something else was not, the step says which and why: a name the type does not have,
or a value that was not of the kind the field takes. **`title` is never in that list**: it is the
container's title whether or not the type's schema declares one, and reporting it as ignored told the
model its call had not worked when it had.

**`edit_document`** — changes part of a markdown body in place (ADR 0159). Takes `edits`, a list of
`{ find, replace, all? }`: each `find` must be the source's exact text — copied from `read_document`,
without its line numbers — and must occur **once** unless `all` is set. The edits apply in order and all
or nothing: one that does not match refuses the whole call, naming which and why (line numbers copied,
whitespace changed, text taken from `read_container`). The change is spliced into the document where
the text was, so everything else on the page — carets, sections, embeds — keeps its identity; the answer
quotes the changed lines as they now read. It is `edit_container` for a part of a document, and like it
**never escalates**. A reference (`{mode=link}`) is an ordinary thing to write into a page and is
written through unchanged — for one day it was refused and rewritten as a markdown link (ADR 0159,
reversed by ADR 0176).

**`remember`** — keeps one short line about the person or how they work, for later conversations
(ADR 0050). It is appended to an ordinary **document** called `Memory` in their own root, made the
first time anything is remembered and pointed at by `UserSettings.memoryContainerId`; its text is part
of the system message of every turn, capped at 4000 characters. A line longer than 200 characters is
refused with a sentence rather than stored, because this is a list of facts and not a journal.

> There is no `forget`. The memory is a document: the person deletes a line by deleting it, and the
> assistant can edit it with `edit_container` like any other document it may write to. A second
> operation would be a second way to be wrong about what is in there.

**`rename_container`** — changes the title, and nothing else.

> Escalates to 🟡 when the container was not created by the assistant in this conversation. Renaming
> something you wrote is a correction; renaming something somebody else wrote is a decision about
> their work.

**`move_container`** — reparents a container, or reorders it among its siblings via `index`. The
containment rules a person is held to still apply, so a table cannot be moved out of a document and a
folder cannot be moved inside itself.

> Escalates to 🟡 on **either** of two counts: the container was not created by the assistant in this
> conversation, or the destination is inside a mirror. Moving something the assistant made into a
> folder it also made is the one shape that does not ask.

**`copy_container`** — duplicates a container into a parent. **Shallow**: the copy has the original's
content and none of its children, so a copy of a folder is an empty folder, and only types whose
manifest marks them `copyable` can be copied at all. Never escalates, because a copy leaves the
original exactly as it was — and the copy counts as the assistant's own from then on, so renaming or
moving the thing it just made does not turn round and ask.

**`link_container`** — files a **link** to a container somewhere else in the tree. The original does
not move and nothing is duplicated; a link is a second name for one thing. Never escalates.

**`restore_container`** — brings a container back out of the trash, with everything that went in with
it. Never escalates: it only ever puts something back.

**`invoke_capability`** — calls a capability a plugin publishes, through a container of a type that
declares it: `containerId`, the dotted `capability` name, and that capability's own `args`. This is
how the assistant reaches a verb the platform knows nothing about — `table.fromCells`,
`calendar.createEvent`, `file.create`, `literature.fromBibtex`. The capabilities installed on this
instance are listed in the operation's own description, with what each one does; a name that is not
among them is refused with the list rather than gated.

> **Its class is the capability's, not this operation's.** `invoke_capability` is a door, so it
> declares the lowest class it can ever be — 🟢 — and the manifest raises it from there: a capability
> declared 🔵 is 🔵, one declared 🟡 asks, and `humanOnly` means 🔴 with no argument that reaches it.
> A name this instance cannot resolve is 🟡 and then refused with the list of the real ones, so the
> low floor loosens nothing. Some capabilities escalate on a particular _argument_ rather than on
> themselves: `calendar.createEvent` is 🔵 for an appointment and 🟡 the moment it is given
> `invitees`, because a guest list is the part of an appointment that turns into messages later.
> Every capability's class is in its plugin's section below.

**`search_upstream`** — 🟡 in a chat, because the words the assistant chose leave for another
server. Searches the **external system a mirror stands for**: a mail account's IMAP
server, a chat server, a wiki. It exists because `search_containers` reads what this instance holds,
and for a mirror that is the recent part on purpose (§7.7) — the mail from March, the room's first
year and the wiki page nobody here has opened are all upstream and all invisible to it. Takes the
mirror's `containerId`, the words, and a `limit` (≤ 20); the words are passed on untouched, so the
upstream's own syntax works. It is narrowed by what it is called on: a folder searches that mailbox, a
room that room, an account or a server everything it can reach. It is answered only on an account,
folder, server, section, room or wiki site — never on one message or page, whose reach would be the
owner's whole account (ADR 0062). **The results are not containers** —
they have no id here and cannot be read — and each carries an opaque `locator` for the next call.

> **It may not be available at all.** An instance decides whether anything here searches the systems
> its mirrors stand for, and the answer is **no** until an administrator says otherwise
> ([ADR 0062](../adr/0062-a-mirror-can-be-asked-what-it-has-not-fetched.md)). Where it is off this
> operation fails with a refusal rather than an empty answer, for every caller including the
> assistant — the switch is enforced in the one method both the API and this operation go through, so
> there is no door around it. `mirror_upstream` is unaffected: it is reached by clicking a result,
> and where there are no results there is nothing to click.

**`mirror_upstream`** — takes one of those locators back and files the thing behind it in the tree, so
it can be read, quoted and linked like anything else. Answers with a container id, which may be one
that already existed: something already here is not copied twice.

> **Both are 🔵, and neither changes anything of yours.** By the letter of the table above a search
> that writes nothing is 🟢 — it is not, because of the rule about the outside world. A call that
> reaches a wiki, a mail server or somebody's chat spends an API budget that is not ours, appears in
> somebody else's logs, and can get an account rate-limited; a person who agreed the assistant may
> read their tree did not thereby agree it may interrogate their employer's chat server. So both are
> bounded pulls, both spend from the turn's eight, and the ninth asks like every other call that
> leaves the building. On a container with no upstream — a document, a folder — they are refused with
> a sentence, which is most containers in the product.

**`run_action`** — runs one of a container type's own actions: `containerId`, the `action` id, and its
arguments. Actions are the verbs on a mirror — refresh a mailbox, fetch a wiki page, load another page
of a room's history. The class works exactly as it does for a capability: the door declares 🟢, the
action's own declaration raises it, and the installed actions are listed in the operation's
description with what each one does.

> **Both of these doors spend from the turn's pull budget.** A call classified 🔵 or 🟡 costs one of
> the eight, whether or not it actually leaves the deployment, because from the platform's side there
> is no way to tell which do — and once the eight are gone the next one is 🟡 and the approval says
> that is why. A 🟢 call costs nothing: `contacts.search` reads what is already mirrored and
> `calendar.readInvitation` parses text it was handed, and spending the allowance on those would spend
> it on exactly the calls that are meant to be free.

### Always asking — 🟡

**`delete_container`** — moves a container to the trash with everything beneath it. Recoverable
through `restore_container`, and it still always asks, in both modes: it takes a whole subtree out of
view in one call, and what is under something is not always what you remember being under it. The
approval body names how many containers are going.

### Never — 🔴

| Operation                                                                                   | Why                                                                                                |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Sharing, and any change to permissions                                                      | Who may see something is yours to decide. Stated in the system prompt as well as enforced.         |
| Reading or writing container secrets                                                        | No client can read them at all (ADR 0010); the assistant is a client.                              |
| Installing, upgrading, enabling, disabling or configuring a plugin; issuing a service token | Administration, and it changes what everyone in the deployment gets.                               |
| Purging the trash                                                                           | Not recoverable.                                                                                   |
| Uploading or replacing blob bytes directly                                                  | Bytes come in through a plugin's own capability (`file.create`), which knows what to do with them. |
| Anything that pushes to an external system                                                  | Sending, posting, reacting, editing upstream, inviting, marking read upstream. Listed per plugin.  |

---

## 3. The platform's own types

### `directory` — a folder

Pure structure (`structural: true`): no view of its own, clicking one in the sidebar expands it. Holds
anything.

- **Text:** its listing — the titles and types of what is inside it. A folder's content _is_ its
  children, and reading one returns them rather than "no text".
- **Assistant may create:** yes.

Everything in "Operations every container has" applies unchanged. What is particular to a folder:

| Operation          | Class | What it does                                                                                                                       |
| ------------------ | ----- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `delete_container` | 🟡    | Trashes the folder **and everything in it**. The approval body names how many containers that is.                                  |
| `copy_container`   | —     | Not offered: directories are `copyable: false`, because a copy is shallow and an empty folder named after a full one helps nobody. |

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

- **Text:** the plain-text projection — no markup, no link targets, no embeds. `read_document` is the
  markdown source.
- **Assistant may create:** yes, with content, embeds and references included.

| Operation                    | Class | What it does                                                                                                                       |
| ---------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `read_document`              | 🟢    | The markdown source, with line numbers, headings and the embeds named.                                                             |
| `edit_document`              | 🔵    | Replaces exact passages in place, all or nothing.                                                                                  |
| `edit_container` (`append`)  | 🔵    | Adds markdown at the end.                                                                                                          |
| `edit_container` (`replace`) | 🔵    | Rewrites the whole body. In ask mode you are asked before it happens; in auto mode it just happens, which is what auto mode means. |

### `document.section` — a heading and what is under it

Derived from the document's headings on every settle (ADR 0011), not stored separately.

- **Text:** what is filed under it (an embedded table, say), or its title. Not a slice of the page's text:
  a section has no body of its own to project, and `read_document` refuses one — read its document.
- **Assistant may create:** no — writing a heading into the document is how a section comes to exist.

| Operation          | Class   | What it does                                                                                       |
| ------------------ | ------- | -------------------------------------------------------------------------------------------------- |
| `read_container`   | 🟢      | What is filed under the heading, or its title. The page itself is `read_document` on the document. |
| `move_container`   | 🔵 / 🟡 | Moving a section moves its text inside the document. Escalates like any other move.                |
| `delete_container` | 🟡      | Removes the heading and its text from the document.                                                |
| `rename_container` | 🔵 / 🟡 | Rewrites the heading line.                                                                         |

### `workflow` — a graph the platform runs on its own

A workflow is steps and wires: a trigger, some operations, a model asked a question, a branch. It runs
**as the person who switched it on, with everything they can reach**, which is why the two halves of it
are split between the assistant and them (ADR 0057, ADR 0112 §4). A copy arrives switched off. An
`operate` step refuses any plugin or upstream call that would ask in a chat.

- **Text:** what it does, step by step, in the order it runs (`graphToText`). Positions are left out —
  where a box sits is layout, not meaning.
- **Assistant may create:** yes, and may fill in — with `write_workflow`, not `edit_container`. A
  graph is a CRDT the platform owns, so it has no markdown body and no `agentSchema`.

| Operation             | Class | What it does                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_workflow_steps` | 🟢    | The steps a graph may be built from, with the ports each takes and gives. Depends on what is installed, so it is asked rather than remembered.                                                                                                                                                                                                                                          |
| `read_workflow`       | 🟢    | The graph as it stands, in the shape `write_workflow` takes — steps with their config and bindings, wires with their ports, coordinates. What the text projection leaves out (ADR 0057).                                                                                                                                                                                                |
| `write_workflow`      | 🔵    | Replaces the steps and wires. Lays the boxes out when no coordinates are given, and answers with what is still missing — the same sentences the canvas shows.                                                                                                                                                                                                                           |
| `edit_container`      | —     | Not offered: a workflow's content is not markdown. It answers "no editable field called content".                                                                                                                                                                                                                                                                                       |
| turning a workflow on | 🔴    | **There is no operation for it, in any mode**, and writing a graph switches the workflow off. Since ADR 0035 a `confirm` step in a graph runs rather than parking — it was approved by being drawn — which makes the switch the _only_ place that authority is granted, and the reason it is the person's alone. Authoring is the assistant's; enabling is the person's, on the canvas. |

> `write_workflow` replaces the whole graph rather than merging into it. Merging needs a rule for what
> happens to a step nobody mentioned, and every answer to that surprises somebody. So `read_workflow`
> first if you are changing one, and send back the steps you mean to keep — not `read_container`,
> whose prose has no ports and no bindings in it (ADR 0057).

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

- **Text:** **the words on the canvas** — every text element, frame name and link target, in reading
  order, from the drawing plugin's own service. Nothing about the shapes, the arrows or the layout,
  and that limitation is deliberate: the useful thing a diagram contributes to a search or an answer
  is what is written on it, and a sentence invented about "three rectangles connected by arrows" would
  describe the file format rather than the drawing. A canvas with no words in it answers with nothing,
  which is honest. Without `DRAWING_SERVICE_TOKEN` set there is nobody to ask and the answer is the
  title.
- **Assistant may create:** an empty drawing, yes. Filling one is not offered — a scene is geometry
  and the assistant has no way to mean anything by a coordinate.

### `table` — a grid whose cells are containers

Content is `table@1`; a cell is a text container of its own.

- **Text:** **the grid as a markdown table**, from the table plugin's own service — the shape a model
  reads best and a person reads at all. Row and column ids never appear; a pipe inside a cell is
  escaped so it cannot end the column early. A grid whose first row is not a header still gets an
  empty header rather than invented column names. Without `TABLE_SERVICE_TOKEN` set the answer is the
  title, which is what "summarise the figures in this table" used to be answered from.
- **Assistant may create:** yes, and fill — `create_container` for the grid, `table.setCells` for what
  is in it (ADR 0036). Until 2026-08-24 only the first half worked, which is the failure that ADR is
  about: a real run made the document, made a 4 × 2 table, tried `table.fromCells`, tried
  `edit_container`, and printed the table it could not write into its answer. The cells are `table@1`
  and a layout the platform does not own was, until then, writable by a browser and nothing else.

| Operation                      | Class | What it does                                                                                                                                                                                  |
| ------------------------------ | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_container`             | 🔵    | Title, `rows`, `columns`. The grid exists and is empty; the view reads the size the first time it opens one.                                                                                  |
| `table.setCells` (capability)  | 🔵    | Replaces the table's contents with a rectangle of strings, first row the header unless `headerRow` is false. Called **on the table**, so make it first. Writes nothing outside it.            |
| `table.fromCells` (capability) | —     | **Browser-only** (`browserOnly` in the manifest), because it is what a person's paste calls and it _creates_ a container. Not in the assistant's list at all; asking for it by name says why. |

### `hylimo` — a diagram that is a program

Content is `hylimo@1`: one text container called `source`, holding SyncScript (ADR 0085).

- **Text:** **the source**, from the HyLiMo plugin's own service — and the choice is the opposite of
  the drawing's above, for a reason that is a property of the two formats rather than a preference. A
  drawing is geometry with words scattered on it, so the words are the only part worth reading. A
  HyLiMo diagram _is_ its program: the classes, their operations, the direction of every connection
  and the order of every message are all in the text, structured, in a language a model reads better
  than it would read a bag of labels scraped off a canvas. Searching for `getItems` in a sequence
  diagram matches what somebody wrote. Without `HYLIMO_SERVICE_TOKEN` set there is nobody to ask and
  the answer is the title.
- **Assistant may create:** yes, and fill — `create_container` for the diagram, `hylimo.setSource`
  for what is in it. Filling is offered here and not for a drawing because SyncScript is a language
  with a specification and a syntax the assistant can be right or wrong about, where a scene is
  coordinates it has no way to mean anything by.

| Operation                       | Class | What it does                                                                                                                                                                                                                   |
| ------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `create_container`              | 🔵    | Title only. The diagram exists and is empty; a person opening one is offered a starting shape, and the assistant fills it with the capability below.                                                                           |
| `hylimo.setSource` (capability) | 🔵    | Replaces the diagram's whole source. Called **on the diagram**, so make it first. Writes nothing outside it, and does not check the syntax — a diagram that does not parse shows its error in the pane, where it can be fixed. |
| `edit_container`                | —     | Not offered: a diagram's content is not markdown, so there is nothing for the platform's own content editor to write.                                                                                                          |

---

## 5. Mail

Everything here is mirrored from an IMAP account you configured. The tree is
account → folder → thread → message, with drafts alongside.

**The line, for this plugin:** the assistant reads your mail, writes drafts, and cannot make anything
leave the building — including a read receipt.

### `mail-account`

- **Text:** the account's own description — address, host, folder count. Never the password.
- **Assistant may create:** no (`requiresConfiguration`: it needs a host and a credential from you).

| Operation                        | Class | What it does                                                                                                                                                                                                                                                                   |
| -------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `refresh` (action)               | 🔵    | Asks the server whether anything new arrived, and mirrors what has. Counts against the turn's pull budget. The service already does this every 60 seconds on its own.                                                                                                          |
| `importHistory` (action)         | 🟡    | Reads every folder back to its **first mail**, page after page (ADR 0027). Always asks, in both modes: its manifest carries the sentence to ask with, and it is a sustained load on somebody else's server. Usually already running — it is an account setting, on by default. |
| `stopImport` (action)            | 🔵    | Ends an import in progress. Safe by construction — it only ever does less.                                                                                                                                                                                                     |
| `search_upstream`                | 🔵    | IMAP `SEARCH`, across the account's mailboxes — inbox, sent, archive first, junk and trash last, eight of them at most. Envelopes only: a subject, a sender, a date.                                                                                                           |
| `mirror_upstream`                | 🔵    | Fetches one of those mails and files it where the mirror would have. The body arrives with it, so `read_container` works from then on.                                                                                                                                         |
| reading or writing `password`    | 🔴    | It is a container secret. No client sees it (ADR 0010).                                                                                                                                                                                                                        |
| changing the host, port, address | 🔴    | Reconfiguring an account is administration of a credentialed connection.                                                                                                                                                                                                       |

### `mail-folder`

- **Text:** the listing — who wrote, when, the subject.
- **Assistant may create:** no. Folders arrive by mirroring.

| Operation                                | Class | What it does                                                                                                        |
| ---------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------- |
| `list_children`                          | 🟢    | Pages the folder. A folder with 40 000 mails lists a window, not the whole thing.                                   |
| `create_container` (a `mail-draft` here) | 🔵    | Starts a new draft in this folder.                                                                                  |
| `search_upstream`                        | 🔵    | The same IMAP search, narrowed to **this mailbox** — the folder's own path.                                         |
| `emptyFolder` (action)                   | 🔴    | Empties Trash or Junk **on the server**, for good (ADR 0164). A person presses Empty; there is no operation for it. |

### `mail-thread`, `mail-message`

- **Text:** the message body as markdown. The mirror stores it that way — `mail-message` declares
  `document@1`, the one layout the platform reads itself — so this needs no round trip to the mail
  service at all.
- **Assistant may create:** no. A message exists because it arrived.

| Operation                              | Class | What it does                                                                                                                                                                                                              |
| -------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_container`                       | 🟢    | The body. On a thread, every message in order.                                                                                                                                                                            |
| `rename_container`                     | 🟡    | Changes the subject **shown here**, not on the server. Always asks, because it makes a local copy disagree with the original.                                                                                             |
| `move_container`                       | 🟡    | Files it elsewhere in your tree. Does not move it on the server.                                                                                                                                                          |
| `delete_container`                     | 🟡    | Trashes the local copy. Does **not** delete it from the mailbox, and a mailbox that resets its `UIDVALIDITY` re-reads and brings it back.                                                                                 |
| `read` (action)                        | 🔴    | Marks the message **seen on the IMAP server**. A push wearing a read's name. No assistant task needs it, and "forty mails marked read while looking something up" is invisible until you go looking for one you remember. |
| `loadImages` (action)                  | 🔴    | Fetches the message's remote images from whatever hosts the sender named — servers you never connected to, each of which learns the mail was opened. The one fetch in the product that is a signal to a stranger.         |
| `trash` / `junk` / `notJunk` (actions) | 🔴    | Moves the mail to Trash, to Junk, or out of Junk **on the server** (ADR 0164); Delete in Trash deletes it for good. A person presses the button. `delete_container` still only removes the local copy.                    |
| attachments                            | 🟢    | They are `file` containers under the message; read as files, subject to the same safe/unsafe rules.                                                                                                                       |

### `mail-draft` — an unsent mail

- **Text:** the draft body as markdown.
- **Assistant may create:** **yes.** This is the drafting half of §8's promise.

| Operation                                    | Class | What it does                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_container`                           | 🔵    | Makes a draft with a subject, a body and, through `agentSchema`, **recipients** — `to` and `cc`. A draft with no addressee is one a person has to re-address by hand, at which point they may as well have written it. There is no `bcc`, here or anywhere else in the plugin.                                                                        |
| `edit_container`                             | 🔵    | Rewrites or appends the body; patches subject and recipients.                                                                                                                                                                                                                                                                                         |
| `send` (action)                              | 🔴    | Puts the message on the SMTP server. The single hardest limit in the product. There is no dialog, no mode and no argument that reaches it — a person presses send.                                                                                                                                                                                    |
| `cancelSend` (action)                        | 🔴    | Takes back a mail the service is still holding, making it an ordinary draft again (`service/courier.ts`). Pushes nothing upstream; 🔴 because only the composer's Stop button reaches it — no tool, no capability. The request it cancels is sealed by the service, so writing the draft's `sending` field yourself neither sends nor stops anything. |
| `saveDraft` (action)                         | 🔴    | Saves the draft into the server's Drafts mailbox, where every other mail client shows it (ADR 0164). The composer does it as a person types. A draft the assistant writes reaches the server only once somebody edits it in the composer; a draft saved in another client arrives here by mirroring.                                                  |
| `sendInvitation` / `contacts.sendInvitation` | 🔴    | Mails an iMIP invitation. Same rule; the fact that a calendar asked for it changes nothing.                                                                                                                                                                                                                                                           |
| `contacts.search` (capability)               | 🟢    | Who this account has corresponded with, from what is mirrored. A local read of your own mail — it contacts nobody.                                                                                                                                                                                                                                    |

---

## 6. RocketChat

server → group → channel → message, plus a `people` branch.

**The line, for this plugin:** the assistant reads the rooms you have mirrored, writes drafts, and
cannot make anything appear on the server — not a message, not an emoji, not a read receipt.

### `rocketchat-server`

- **Text:** the server's description — URL, the channels mirrored.
- **Assistant may create:** no (`requiresConfiguration`).

| Operation                           | Class | What it does                                                                                                                                                                                                       |
| ----------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| reading/writing `password`, `token` | 🔴    | Container secrets.                                                                                                                                                                                                 |
| `contacts.search` (capability)      | 🟢    | People on this server by name or handle. Reads what is mirrored locally.                                                                                                                                           |
| `search_upstream`                   | 🔵    | `chat.search`, one request per room — the twelve most recently spoken in, four at a time. RocketChat has no search that spans rooms, so this bound is the whole of it.                                             |
| `mirror_upstream`                   | 🔵    | Fetches one of those messages and files it in its room, threaded and attached as the mirror would have. Does not tell the server anything was read.                                                                |
| `rocketchat.startDirectMessage`     | 🔴    | **Creates a conversation upstream** if one does not exist — visible to the other person as you starting a chat with them. Push.                                                                                    |
| `createChannel` (action)            | 🔴    | **Makes a channel on the server**, visible to everybody who can see it, with whoever was named already in it. Push, and one of the loudest here. Not reachable: there is no tool and no capability, only a button. |

### `rocketchat-channel` — a room

- **Text:** the messages mirrored so far, in order, with authors.
- **Assistant may create:** no.

| Operation                           | Class | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_container` / `list_children`  | 🟢    | The room as mirrored. Nothing reaches the server.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `refresh` (action)                  | 🔵    | Checks for new messages. Bounded, counts against the pull budget.                                                                                                                                                                                                                                                                                                                                                                                    |
| `history` (action)                  | 🔵    | Loads **one more page** of older messages — the same paging your scroll does. Bounded per call and against the turn's budget; the 9th pull in a turn escalates to 🟡.                                                                                                                                                                                                                                                                                |
| `fetchAll` (action)                 | 🟡    | Reads the room back to its **first message** and imports it in order, replacing what is mirrored (ADR 0176). Always asks, in both modes: its manifest already carries the sentence to ask with, it is a sustained load on somebody else's server, and it drops the room's messages before it writes them again.                                                                                                                                      |
| `stopFetching` (action)             | 🔵    | Ends a fetch in progress. Safe by construction — it only ever does less.                                                                                                                                                                                                                                                                                                                                                                             |
| `search_upstream`                   | 🔵    | The same search narrowed to **this room**, which is one request rather than twelve — and reaches its whole history, not the pages anybody has scrolled back to.                                                                                                                                                                                                                                                                                      |
| `read` (action)                     | 🔴    | Tells the server you have read the room. Push.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `send` (action)                     | 🔴    | Posts a message.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `react` (action)                    | 🔴    | Puts an emoji on somebody's message, under your name, visible to the room. Small, public, and not the assistant's to do.                                                                                                                                                                                                                                                                                                                             |
| `edit` (action)                     | 🔴    | Rewrites a message already posted, upstream.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `interact` (action)                 | 🔴    | Presses a button or picks from a menu that a RocketChat app drew in a message — a vote in a poll — under your name (ADR 0230). Not deferrable and not reachable: a button, no tool and no capability.                                                                                                                                                                                                                                                |
| `rocketchat.commands` (capability)  | 🟢    | The server's slash commands and, for one whose form somebody has opened, that form's fields (`poll/option-0`, labels, options, buttons) — what a form draft's `answers` name (ADR 0231). Reads what is mirrored; runs nothing.                                                                                                                                                                                                                       |
| `rocketchat.checkForm` (capability) | 🟢    | Checks a form draft's command and `answers` against the form as the server knows it and answers with them cleaned to its own fields and choices — and the presses the form needs to hold them (`stepsNeeded`) — or with what does not fit and why. Writes nothing.                                                                                                                                                                                   |
| `rocketchat.draftForm` (capability) | 🟡    | Makes that draft in the room (or replaces one, `draftId`): `command` and the cleaned `answers`, no text — the only way to draft an app's form. Refuses answers that do not fit, and answers for a form nobody has opened on this server. Asks first, as creating anything in a mirrored room does.                                                                                                                                                   |
| `rocketchat.formSteps` (capability) | 🟡    | Takes the draft's command line (`command`), refused unless it is the draft's, so the question names what runs. Steps on the RocketChat server in a form draft: opens its form (runs the command) if it is not open yet, then presses the controls named — a button by its words, a menu by its field with a value — never the submit. One approval for the list; the question shows the steps. Answers with what was done and the form's fields now. |
| `runCommand` (action)               | 🔴    | Runs the slash command a draft starts with, as you (`commands.run`). An app's command opens its form onto the draft; a built-in acts at once. Not deferrable and not reachable: Enter in the composer, no tool and no capability.                                                                                                                                                                                                                    |
| `formAction` (action)               | 🔴    | Presses a button or menu inside an app's form ("Add a choice"), checked against the form the draft holds. A press, so 🔴 like `interact`.                                                                                                                                                                                                                                                                                                            |
| `submitForm` (action)               | 🔴    | Submits an app's form — makes the poll. Only fields the stored form has are sent. The form's Submit button and nothing else.                                                                                                                                                                                                                                                                                                                         |
| `createDiscussion` (action)         | 🔴    | **Makes a room upstream** hanging off this one, and posts its opening message under your name. Push, for the same reasons `send` is. Not reachable: a button, no tool and no capability.                                                                                                                                                                                                                                                             |

### `rocketchat-message`

- **Text:** the message body as markdown.

| Operation          | Class | What it does                                                                                                                                                                                                 |
| ------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `read_container`   | 🟢    | The body, as markdown. Like a mail message, the mirror stores `document@1`, so the platform reads it without asking the RocketChat service anything.                                                         |
| `delete_container` | 🟡    | Removes the **local** copy. The message stays on the server. RocketChat's own retention deletes files and we deliberately do not (§7.7), so a local delete is a real loss of the only copy of an attachment. |

### `rocketchat-draft` — an unsent message

A message written but not posted. It lives in your tree and nobody on the server can see it, which is
why writing one is not a push.

- **Text:** the draft body as markdown.
- **Assistant may create:** **yes** — the drafting half of the same promise mail's drafts carry.

| Operation          | Class | What it does                                                                                                                                                      |
| ------------------ | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_container` | 🔵    | Makes a draft with a body and, through `agentSchema`, the room it is bound to — not a form an app opens (/poll): that is `rocketchat.draftForm`, which checks it. |
| `edit_container`   | 🔵    | Rewrites or appends the body; patches the binding.                                                                                                                |
| `send` (action)    | 🔴    | Posts it to the room, under your name. The same hard limit as a mail's `send`: no dialog, no mode and no argument reaches it, because a person presses send.      |

### `rocketchat-user` — a person

- **Text:** their name, handle and status, as mirrored.
- **Assistant may create:** no. People exist because the server says so.

Its only capability is `rocketchat.startDirectMessage`, and it is 🔴: opening a direct message
**creates the conversation upstream** if there is not one already, which the other person sees as you
starting a chat with them. That is a push, and no mode reaches it.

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
| `search_upstream`          | 🔵    | `list=search`, one request for the whole namespace — the wiki's own search, its own syntax, its own highlighted extract. The cheapest of the three mirrors', and the one that adds the most.      |
| `mirror_upstream`          | 🔵    | Fetches one page found that way and files it as a row with its text. A redirect is followed once, to the page it points at.                                                                       |

### `mediawiki-page`

- **Text:** the page, translated to markdown at mirror time.
- **Assistant may create:** no. Pages arrive from the wiki.

| Operation          | Class | What it does                                                                                                                                                                                                                                                                                                                               |
| ------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `read_container`   | 🟢    | The page — if it has been fetched.                                                                                                                                                                                                                                                                                                         |
| `page` (action)    | 🔵    | Fetches **this one page's** text. Bounded, one request, counts against the pull budget. This is the sensible middle: the assistant reads a wiki page it needs without anyone deciding to mirror the whole wiki. Needs `view`, not `edit`: opening an unfetched page is what calls it, and a wiki shared read-only is still a wiki to read. |
| `refresh` (action) | 🔵    | The site's listing pass, asked for from a page in it — ids and revisions, no text — when the person owns the site; for anyone else it checks only this page. Also `view`.                                                                                                                                                                  |
| `edit_container`   | 🔴    | The mirror is one-way (ADR 0014). A local edit would be silently overwritten by the next pass, which is worse than refusing.                                                                                                                                                                                                               |
| `search_upstream`  | 🟡    | Searches the **whole wiki**, so it is answered for a page only when the person owns the site; on a page shared alone it finds nothing upstream. The scope is the reason the panel labels these results "on the server".                                                                                                                    |

### `mediawiki-categories` / `mediawiki-category`

The `Categories` drawer, and one category as a folder of **links** to the pages filed under it. A page
belongs to as many categories as it names and a container has one parent, so a category is an index
over the mirror rather than more of it: the page stays under its site and appears in each of its
categories. Subcategories are links to the sibling folder, which is how a wiki's category _graph_
survives being put in a tree.

A category is also a **page**: where somebody wrote the `Category:` page, the mirror reads it and
keeps the markdown on the folder (`config.description`, `service/mirror.ts`). It is not a
`document@1` on purpose — the platform answers a type declaring one with that document _alone_, and
most categories on a wiki have no page at all, so the members would have gone missing from the
answer. The service composes both halves instead.

- **Text:** what the wiki says the category is for, then the titles of what is filed under it (up to
  200, with a line saying how many more the wiki has). For a category the list is not a fallback but
  the point, since "what is in Internal" _is_ the list; the description is the half that says what
  _should_ be in it.
- **Assistant may create:** no. The wiki decides what is filed where.

| Operation          | Class | What it does                                                                                                                                                                                                                                                      |
| ------------------ | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_container`   | 🟢    | The description, and the members that are mirrored here. Almost always fewer than the wiki has — the mirror keeps a window and a category spans the whole site — and the folder records both counts, so "the rest of this category is on the wiki" is answerable. |
| `refresh` (action) | 🔵    | The site's listing pass, reached from a category: what is filed where, and which `Category:` pages have been edited. Same operation as on the site — the service walks up to it.                                                                                  |
| `edit_container`   | 🔴    | Membership and the description are the wiki's. Filing a page here would be an upstream edit the mirror cannot make and the next pass would undo.                                                                                                                  |

---

## 8. Calendar and Literature

### `calendar` / `calendar-period`

- **Text:** the events inside, each with its date, from the calendar plugin's service. Bounded — it
  pages the children rather than listing a decade — and an entry that is not an event is listed by
  title and type like any other child.
- **Assistant may create:** yes.

### `calendar-event`

Fields live in `container.config` (ADR 0021); the notes are a `document` child.

- **Text:** the title, when it is, where it is, and **the notes page beneath it** — composed by the
  calendar plugin's own service. The notes are a `document` container owned by a plugin the calendar
  may not import, so it asks the platform for that container's text with the ticket it was given,
  which is how the two meet without either knowing the other exists. Dates are written in
  `CALENDAR_LOCALE` and `CALENDAR_TIMEZONE`, because there is no reader to ask on the server side and
  "3/4" is two different days depending on where you read it. Without `CALENDAR_SERVICE_TOKEN` set the
  answer is the title.
- **Assistant may create:** yes, **with a start time** — which the door it goes through, `agentSchema`,
  is what makes possible.

| Operation                              | Class   | What it does                                                                                                                                                                                                                                                                                                |
| -------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_container`                     | 🔵      | Title, start, end, all-day, location, notes. **The `agentSchema` has no `invitees` field**, so this door cannot write a guest list at all.                                                                                                                                                                  |
| `edit_container`                       | 🔵      | The same fields, changed.                                                                                                                                                                                                                                                                                   |
| `calendar.createEvent` (capability)    | 🔵 / 🟡 | The plugin's own door, which mail uses when it finds an invitation. It **does** take `invitees` — so it is 🔵 without them and **🟡 with them**. Writing a guest list sends nothing (ADR 0029), but a list of people is the part of an appointment that turns into messages later, so you see it first.     |
| `calendar.readInvitation` (capability) | 🟢      | Reads iCalendar text or finds a date in prose. Creates nothing, contacts nobody.                                                                                                                                                                                                                            |
| `calendar.applyResponse` (capability)  | 🔵      | Records what an arriving message says about an event this instance already has: an attendee's answer, or the organizer calling it off (ADR 0029). Writes; reaches nothing outside. The `UID` in the message is both the lookup and the permission check, so it can only touch an event the caller may edit. |
| `contacts.sendInvitation`              | 🔴      | Delivery. Mail or chat, it makes no difference — an invitation, an answer to one, or a cancellation.                                                                                                                                                                                                        |

### `literature-library` / `literature` — a paper

The record is `config`; the reading notes are a `document` child; the PDF is a `file` child.

- **Text:** _(via the literature service, which exists.)_ The record — authors, title, year, DOI,
  abstract — and the notes page under it.
- **Assistant may create:** yes.

| Operation                            | Class   | What it does                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------ | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_container`                   | 🔵      | A source with its fields filled, through `agentSchema`.                                                                                                                                                                                                                                                                       |
| `literature.fromBibtex` (capability) | 🔵      | One source per BibTeX entry, from text the assistant already has — a `.bib` file in your tree, or a citation in a paper it just read. Contacts nobody.                                                                                                                                                                        |
| `lookup` (action)                    | 🔵 / 🟡 | Resolves a **DOI, arXiv id, PubMed id or ISBN** against doi.org / arXiv / PubMed / Open Library — 🔵, bounded, one request, against the pull budget. Given **a URL** instead it is 🟡: a URL the assistant chose is the "no internet search" line, and asking is the difference between resolving an identifier and browsing. |
| `searchSources` (action)             | 🔵      | Crossref and PubMed, asked what papers are called this (ADR 0073). One request each, bounded rows, no paging, and it **creates nothing** — the answer is candidates to pick from. Against the pull budget, like `lookup`; it is a bibliographic index rather than the web, which is why it is not the 🟡 a URL is.            |
| `fetchPdf` / `attachPdf` (action)    | 🟡      | Downloads the paper from a publisher and files it. Always asks: it fetches from a host nobody configured, through the URL guard of ADR 0034, and stores what comes back.                                                                                                                                                      |

### `probe`

A test fixture. Its manifest says the assistant has no business creating one, and that is now true —
though not by the flag it might look like. `offered` stayed **true**, because a person still makes a
probe from the sidebar's "New…" menu and the end-to-end suite clicks it there. What excludes it is
that the type declares **no `agentSchema`**: a type with no create schema is not a type the assistant
can create, which is the same check that lets any plugin close this door without a flag for it.

---

## 9. Three things that are true of the whole surface

Stated once here rather than repeated in every table above.

**A projection service has to be running.** A `calendar-event`, a `table` and an `excalidraw` store
their content in a shape only their own plugin can read, so the platform asks that plugin's service
what the container says. Each needs a token in `.env` — `CALENDAR_SERVICE_TOKEN`, `TABLE_SERVICE_TOKEN`,
`DRAWING_SERVICE_TOKEN` — and without one those three types answer with their title. Nothing else
breaks; the answer is just thinner, and `read_container` reports which kind of source replied, so a
caller can tell a title from a body.

**A capability whose only implementation is browser code is not reachable.** The capability registry
is a thing that exists in a page, and the server has no page, so such a capability answers "that
plugin's service does not implement it" — a true and actionable sentence rather than a silent failure.
The ones with side effects worth classifying are service-side anyway, because anything that reaches
outside this deployment has to be.

**The assistant acts as you, and can reach nothing you cannot.** Every operation goes through the same
permission walk a click goes through (ADR 0009), so approving something you are not allowed to do
still fails — a class only ever decides whether you are asked first. And every call it makes is in the
transcript afterwards, with its class beside it.
