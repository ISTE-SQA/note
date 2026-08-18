# The agent's surface — what it can reach, what it cannot, and what nobody wired up

**Date:** 2026-08-19 · **Scope:** every plugin in `packages/plugins/*`, the platform's own container
types, and `packages/server/src/agent/*`. Read against `Note.md` §5/§7/§8, ADR 0009, ADR 0010 and
`PLAN.md` M10.

---

## 0. The one-paragraph answer

The agent has **six tools**, all of them platform-generic, and **no plugin has ever added one**. It
reads and writes the container tree as the signed-in user, and every plugin-specific verb in the
product — send a mail, post a chat message, fetch a wiki, invite somebody, look up a DOI, attach a
PDF, refresh a mailbox — is unreachable from it. That is not a policy the agent enforces at call
time; it is the shape of `agent/tools.ts`, which contains no HTTP client and no bridge to the
capability registry. The guardrail in `Note.md` §8 ("may draft, may never send") therefore holds
today **by absence, not by check** — and the two mechanisms that were designed to make it hold by
check, `capability.humanOnly` and per-type `agentSchema`, are declared in the manifests and read by
no code at all.

There is also **no approval mechanism anywhere in the agent path**. Category B below is empty, and
that is the single largest gap: everything the agent can do, it does silently, and everything it
cannot do, it cannot do even with a person watching and willing to say yes.

---

## 1. How the agent's authority is actually constructed

Four mechanisms, in the order they bind:

| #   | Mechanism                | Where                                                                                | Effect                                                                                                                                                                                        |
| --- | ------------------------ | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Acts as the user**     | [tools.ts](../../packages/server/src/agent/tools.ts) — every tool takes `ctx.userId` | No agent principal, no service account. A container the user cannot read, the agent cannot read. `edit_container` calls `acl.require(userId, id, "edit")` before anything is read or written. |
| 2   | **A fixed tool list**    | [tools.ts:63](../../packages/server/src/agent/tools.ts#L63) `buildTools()`           | Six tools, hardcoded. Not extensible by a plugin.                                                                                                                                             |
| 3   | **Markdown-only writes** | [content.ts:35](../../packages/server/src/containers/content.ts#L35)                 | The platform writes `document@1` and nothing else. Any other CRDT layout is refused rather than mangled.                                                                                      |
| 4   | **A bounded loop**       | [runtime.ts:32](../../packages/server/src/agent/runtime.ts#L32) `maxRounds = 6`      | Six tool rounds, then a forced round with `tools: []` and an instruction to answer from what it has. Stop and "answer now" use the same mechanism.                                            |

What is **not** in that list: any rate limit on writes, any diff preview, any dry run, any per-tool
permission toggle, any admin or per-user switch to put the agent in read-only mode.

---

## 2. Exposed to the agent **without confirmation**

All six. Every one of these runs the moment the model asks for it; the user sees it in the transcript
as a collapsed step **after** it has happened.

### 2.1 Read

| Tool                | What it reaches                                                                                                                                            | Guard                                                                      |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `search_containers` | Full-text search across everything the user can read: `q`, `type[]`, `container` subtree, `limit` ≤ 20                                                     | `SearchService` → recursive-CTE ACL join                                   |
| `list_children`     | Any container's children, `depth` ≤ 4, ≤ 100 per level, ≤ 300 nodes per walk. **With no id, lists the roots** — including every root shared with the user  | `containers.children()` per level; an unreadable child is skipped silently |
| `read_container`    | `document` → full markdown source (≤ 20 000 chars). Everything else → the server's search-index body. A directory returns its listing instead of "no text" | `containers.get()` (`view`)                                                |
| `container_info`    | Type, id, `updatedAt`, **full ancestry path**, containers it embeds, containers that embed it                                                              | `acl.resolve` per referenced container; ancestry stops where access stops  |

**Reach, stated plainly:** the agent can enumerate the user's entire tree — every root, every folder,
every mail account, every chat server, every wiki mirror — and read the title of every container in
it, in a handful of calls. Titles are frequently the most telling thing in the system
(`SearchService` says so itself about shared subtrees).

### 2.2 Write

| Tool               | What it does                                                                                                                                                                | Guard                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `create_container` | Creates a container of any **offered, non-`requiresConfiguration`** type under any parent the user may edit, and writes markdown into it if the type's CRDT is `document@1` | `containers.create()` → `acl.requireActor(parent, "edit")` + `assertCreatableIn` |
| `edit_container`   | `replace` or `append` markdown on any `document@1` container                                                                                                                | `acl.require(id, "edit")` **before** the read, then `content.apply()`            |

The **14 types the agent can create today**, derived from the manifests (`offered && !requiresConfiguration`):

| Type                 | Plugin           | Content the agent can fill                                                                                   |
| -------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------ |
| `document`           | document         | ✅ markdown                                                                                                  |
| `mail-draft`         | mail             | ✅ markdown (body only — see §5.3)                                                                           |
| `rocketchat-draft`   | rocketchat       | ✅ markdown (body only — see §5.3)                                                                           |
| `directory`          | core / directory | — (structural)                                                                                               |
| `chat`               | core             | — (a second agent chat, empty)                                                                               |
| `table`              | table            | ❌ `table@1`, refused                                                                                        |
| `excalidraw`         | excalidraw       | ❌ `excalidraw@1`, refused                                                                                   |
| `file`               | file             | ❌ no blob, no `config.blobId` — an empty shell                                                              |
| `calendar`           | calendar         | —                                                                                                            |
| `calendar-period`    | calendar         | — (structural)                                                                                               |
| `calendar-event`     | calendar         | ❌ start/end/location live in `config`, which the tool never sets                                            |
| `literature-library` | literature       | —                                                                                                            |
| `literature`         | literature       | ❌ the record lives in `config`                                                                              |
| `probe`              | probe            | ❌ test fixture; its manifest says _"the agent has no business creating fixtures"_ and nothing enforces that |

So of 14 creatable types, the agent can put content into **3**. The other 11 produce a correctly-placed,
correctly-titled, **empty or half-formed** container — an event with no date, a file with no bytes, a
table with no cells, a literature source with no DOI. `create_container` always passes
`config: null, icon: null, linkTo: null`.

---

## 3. Exposed to the agent **with user approval**

**Nothing. This category does not exist in the codebase.**

There is no approval, confirmation, consent or hold-for-review path anywhere in the agent runtime,
the `agent` WS channel, or the chat UI. `ChatStep` ([protocol/agent.ts:38](../../packages/protocol/src/agent.ts#L38))
models a tool call as `state: "running" | "done" | "error"` — there is no fourth state for _awaiting a
person_, and no event type that would carry the question or the answer.

What **does** exist, and is worth naming because it is the shape the agent will eventually borrow:

| Mechanism                 | Where                                                                                                                                             | Who it gates                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `containerAction.confirm` | [protocol/plugins.ts:88](../../packages/protocol/src/plugins.ts#L88) — _"the confirmation is the difference between a menu item and an accident"_ | A **person** in a context menu. Used by `mediawiki.fetchAllPages`, `mediawiki.fetchEverything`, `rocketchat.fetchAll` |
| `capability.humanOnly`    | [protocol/plugins.ts:45](../../packages/protocol/src/plugins.ts#L45)                                                                              | Declared on `contacts.sendInvitation` in mail and rocketchat. **Read by no code.**                                    |
| The `unsafe` blob flag    | §3.4 / file plugin                                                                                                                                | A person deciding to render a file. Not on the agent's path at all — `read_container` reads extracted text regardless |

---

## 4. Forbidden to the agent

Enforced **by absence** — there is no tool, no HTTP client in `agent/tools.ts`, and the browser half
is held to `connect-src 'self'`.

### 4.1 The hard limits from `Note.md` §8

| Limit                                 | How it holds                                                                                                                                                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **No sending, ever**                  | Sending is `POST /api/plugins/:id/rpc` → the plugin's service. The agent has no RPC tool and no way to reach one. Covers `mail.send`, `mail.sendInvitation`, `rocketchat.send`, `rocketchat.startDirectMessage`, `rocketchat.react`, `rocketchat.edit` |
| **No internet**                       | No fetch tool. Covers `literature.lookup`, `literature.attachPdf`, `mail.loadImages`, every MediaWiki and RocketChat fetch                                                                                                                             |
| **No permission changes, no sharing** | No ACL tool. `PUT /api/containers/:id/acl` is unreachable. Stated in the system prompt too                                                                                                                                                             |

### 4.2 Platform operations with no tool

Every one of these is a live REST route the shell uses and the agent cannot:

- **Move, rename, copy, delete, restore** a container (`PATCH`, `/move`, `/copy`, `DELETE`, `/restore`).
  `edit_container` writes body text and cannot change a title.
- **Links** — `linkTo` is always `null`, so the agent cannot file a second reference to anything.
- **Blobs** — no upload, no download, no `POST /api/blobs`.
- **Export** — no `POST /api/containers/:id/export`; PDF/SVG/PNG rendering is out of reach.
- **Secrets** — `PUT /api/containers/:id/secrets`. Correct and by design (ADR 0010).
- **Notifications** — cannot emit one, cannot read the centre, cannot mute.
- **Layout / view groups** — read-only via the context block; cannot open a tab, split a pane or save a workspace.
- **Plugin administration** — install, enable, disable, configure, issue a service token.
- **Its own chat tree** — no fork, no version switch, no read of another conversation except as search hits.

### 4.3 Every plugin capability and action

The capability registry lives in the **browser** ([client/src/lib/capabilities.ts](../../packages/client/src/lib/capabilities.ts)).
The agent runs on the **server**. There is no bridge, so all eight declared capabilities are out of
reach regardless of their `humanOnly` flag:

| Capability                      | Plugin     | `humanOnly` | Reachable by the agent |
| ------------------------------- | ---------- | ----------- | ---------------------- |
| `file.create`                   | file       | –           | ❌                     |
| `table.fromCells`               | table      | –           | ❌                     |
| `calendar.createEvent`          | calendar   | –           | ❌                     |
| `calendar.readInvitation`       | calendar   | –           | ❌                     |
| `literature.fromBibtex`         | literature | –           | ❌                     |
| `contacts.search`               | mail       | –           | ❌                     |
| `contacts.search`               | rocketchat | –           | ❌                     |
| `contacts.sendInvitation`       | mail       | ✅          | ❌                     |
| `contacts.sendInvitation`       | rocketchat | ✅          | ❌                     |
| `rocketchat.startDirectMessage` | rocketchat | –           | ❌                     |

Likewise all eight container actions (`mediawiki.refresh` / `.fetchAllPages` / `.fetchEverything` /
`.stopFetching`, `rocketchat.fetchAll` / `.stopFetching` / `.refresh`, `literature.fetchPdf`).

---

## 5. What is missing

Ordered by how much it costs the product today.

### 5.1 There is no approval path — so the safe answer is always "no tool"

Every plugin verb sits in one of two buckets: _never_ (sending, which is right) or _not yet_ (fetch a
wiki page, create an event with a date, look up a DOI, attach a PDF). The second bucket is only
"not yet" because there is nowhere to put a verb that is fine **if a person says yes**. Building the
bridge without an approval step would force each capability into all-or-nothing, and `humanOnly`
would become the only dial — which is too coarse: `mediawiki.fetchEverything` is not `mail.send`, but
it is not free either, and its manifest already carries the sentence to ask.

**What it needs:** a fourth `ChatStep.state` (`awaiting`), an agent WS event pair carrying the question
and the answer, a composer that renders it, and a runtime that parks the turn. `containerAction.confirm`
is the string to show; `capability.humanOnly` is the flag that means _no button will ever appear_.

### 5.2 The capability bridge (`PLAN.md` M10.2) — the door everything else waits at

`agentSchema` is declared in **nine** manifests (`document`, `directory`, `file`, `table`,
`excalidraw`, `mail-draft`, `rocketchat-draft`, `calendar` ×3, `literature` ×2) and **read by nobody**.
`Note.md` §5.4 lists it as part of the container contract, so on the spec's own terms **no plugin type
except `document` is finished**. The consequences are concrete, not theoretical:

- A calendar event cannot be created with a start time, though §7.9 says events are "created … via
  agent and workflows".
- A table cannot be filled, though `table.fromCells` exists and does exactly that.
- A literature source cannot be created from a BibTeX entry, though `literature.fromBibtex` exists.
- A file cannot be created with bytes, though `file.create` exists.

### 5.3 A draft the agent writes is not a draft anybody can send

This is the sharpest single gap, because it is the one thing §8 explicitly promises the agent _may_ do.

`create_container` writes the **body** and passes `config: null`. A mail draft's recipients live in
`container.config.to` / `cc` / `bcc` ([mail/src/draft.ts:29](../../packages/plugins/mail/src/draft.ts#L29));
a RocketChat draft's room binding is the same shape. So the agent produces a draft with a subject and
a body and **no addressee** — which a person must then re-address by hand, in the plugin's own UI, at
which point they may as well have written it.

The `mail-draft` `agentSchema` was written knowing this: it offers `title` and `content` and
deliberately no recipients. Once the bridge exists, that is the right shape — but the plugin, not the
platform, has to be the one filling `to`, and today nothing does.

### 5.4 The agent cannot read most of what the plugins mirrored

`read_container` has two branches ([tools.ts:410](../../packages/server/src/agent/tools.ts#L410)):

```
if (type === "document") → projection.text()   // handles ANY document@1 type
else                     → search_document.body
```

and `SearchService.body()` ([search/service.ts:340](../../packages/server/src/search/service.ts#L340))
covers exactly three types: `document`, `file`, `chat`. Everything else is indexed by **title only**.

The mismatch is that `DocumentProjection.text()` is already type-agnostic — it checks
`crdtSchema === "document@1"` — so it would return the right text for all of these, and the tool never
asks it:

| Type                 | CRDT         | Agent can read the body?                                  |
| -------------------- | ------------ | --------------------------------------------------------- |
| `mail-message`       | `document@1` | ❌                                                        |
| `mail-draft`         | `document@1` | ❌ — _the agent cannot read back the draft it just wrote_ |
| `mediawiki-page`     | `document@1` | ❌                                                        |
| `rocketchat-message` | `document@1` | ❌                                                        |
| `rocketchat-draft`   | `document@1` | ❌                                                        |
| `calendar-event`     | config       | ❌ (`PLAN.md` records this)                               |
| `literature`         | config       | ❌ (`PLAN.md` records this)                               |

`docs/STATUS.md` states that a mirrored mail body is _"searchable, agent-readable and embeddable the
moment it lands"_. Against the current code that is not so, in either half, and no test covers it —
`packages/server/test/search.integration.test.ts` never indexes a mirrored type. The `M7` "done when"
clause _"the agent can read a thread and draft a reply"_ is half true: it can list the thread and
write the reply; it cannot read the messages.

The one-branch fix (`projection.text()` for any markdown type, and the same predicate in
`SearchService.body`) is small and independent of M10.

### 5.5 Search filters the tool does not expose

`SearchQuery` supports `from` / `to` date bounds and `offset` paging up to 1000. The tool spec exposes
neither, and caps `limit` at 20 where the service allows 50 — so "notes from last week" costs the model
a full-text guess, and there is no second page. §8.1's _"filter by … date"_ is unimplemented for the
agent; _"filter by … tag"_ is unimplemented platform-wide (there are no tags).

### 5.6 Triggers fire into nothing

`mail.received` and `rocketchat.message` are declared in their manifests and no code reads
`manifest.triggers`. §8.2's workflows do not exist: no workflow container type, no runner, no run
history. The agent is strictly reactive — `runtime.ts` says so, correctly, in its own header — and
`PLAN.md` M10's "done when" (a summary produced on a schedule with no browser open) is unstarted.

### 5.7 Smaller, but real

- **No memory, no compaction.** A transcript that outgrows the context window is refused by the
  provider (`PLAN.md` M10.4).
- **A turn does not survive a restart** (deliberate, ADR 0009) — the prompt is left with no reply.
- **One turn per user** — a design choice, but it means the agent cannot work on two things.
- **No admin or per-user kill switch.** `LLM_PROVIDER=mock` is the only lever, and it is deployment-wide.
- **No audit trail outside the transcript.** Tool calls are in `chat_message.steps`, which is deleted
  with the chat; nothing lands in a log a person could review across chats.
- **`probe` is agent-creatable.** Its manifest says the agent has no business creating fixtures; the
  `offered` flag says otherwise, and `offered` is what the tool reads.

---

## 6. Per-plugin summary

| Plugin         | Agent can read                            | Agent can create                              | Agent can write     | Forbidden (no path)                                                               | Missing                                                                                |
| -------------- | ----------------------------------------- | --------------------------------------------- | ------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **document**   | ✅ full markdown                          | ✅                                            | ✅                  | —                                                                                 | Sections (`document.section`) are not creatable and not separately readable; no rename |
| **directory**  | ✅ listing                                | ✅                                            | n/a                 | —                                                                                 | Cannot move/delete/copy what is in it                                                  |
| **file**       | ✅ extracted text (PDF/OCR) via the index | ⚠️ empty shell                                | ❌                  | Upload, download, safe/unsafe override                                            | `file.create`; the `unsafe` flag is invisible to `read_container`                      |
| **table**      | ❌                                        | ⚠️ empty                                      | ❌ (`table@1`)      | —                                                                                 | `table.fromCells`; `agentSchema` unused                                                |
| **excalidraw** | ❌                                        | ⚠️ empty                                      | ❌ (`excalidraw@1`) | —                                                                                 | `agentSchema` unused; no scene text projection                                         |
| **mail**       | ⚠️ titles/subjects only                   | ✅ `mail-draft` (body only)                   | ✅ body             | **send**, **sendInvitation**, `contacts`, `loadImages`, `read`, `refresh`         | Message bodies unreadable (§5.4); drafts have no recipients (§5.3)                     |
| **rocketchat** | ⚠️ titles only                            | ✅ `rocketchat-draft` (body only)             | ✅ body             | **send**, `startDirectMessage`, `react`, `edit`, `history`, `fetchAll`, `refresh` | Same two as mail                                                                       |
| **mediawiki**  | ⚠️ page titles only                       | ❌ (site needs config; pages are mirror-only) | ❌                  | `refresh`, `page`, `fetchAllPages`, `fetchEverything`, `stopFetching`             | Page text unreadable — which defeats §7.8's _"mirrored locally for agent access"_      |
| **calendar**   | ⚠️ event titles only                      | ⚠️ event with no date                         | ❌ (config)         | `createEvent`, `readInvitation`, `sendInvitation`                                 | The whole of §7.9's "created via … agent"                                              |
| **literature** | ⚠️ titles only                            | ⚠️ record with no fields                      | ❌ (config)         | `lookup`, `attachPdf`, `fromBibtex`, `fetchPdf`                                   | Import is the only real way in and the agent has none of it                            |
| **probe**      | ❌                                        | ⚠️ **should not be**                          | ❌                  | —                                                                                 | `offered` should be `false`                                                            |

---

## 7. What I would do, in order

1. **Fix `read_container`** to use `DocumentProjection.text()` for any `document@1` type, and widen
   `SearchService.body()` with the same predicate. Small, independent of everything below, and it
   turns three mirrors (mail, wiki, chat) from title-only into what the docs already claim they are.
2. **Add the approval step** — `ChatStep.state: "awaiting"`, an event pair, a composer affordance.
   Do this _before_ the capability bridge, so the bridge has three buckets to sort into instead of two.
3. **Wire `agentSchema`** into `create_container` / `edit_container` (M10.2), and route plugin
   capabilities through the bridge with `humanOnly` as a hard filter and `confirm` as the prompt text.
   Prioritise `calendar.createEvent`, `table.fromCells`, `file.create`, `literature.fromBibtex` — the
   four that make an existing container type actually creatable.
4. **Expose `from` / `to` / `offset`** on `search_containers`. Two lines, closes §8.1's date filter.
5. **Set `offered: false` on `probe`.**
6. Then M10's remaining depth: turn durability, memory/compaction, workflows.

---

## 8. Sources

Read for this audit: `packages/server/src/agent/{tools,runtime,prompt,provider,chats}.ts`,
`packages/server/src/containers/{content,registry,service,projection}.ts`,
`packages/server/src/search/service.ts`, `packages/protocol/src/{plugins,agent,search}.ts`,
`packages/client/src/lib/capabilities.ts`, all eleven `packages/plugins/*/manifest.ts`, the four
plugin services, `Note.md` §2.3/§2.5/§5/§7/§8, ADR 0009/0010/0021/0023/0024/0029, `PLAN.md` M6–M10,
`docs/STATUS.md`.

Claims about what code does were read from the code. Where a document and the code disagree — §5.4 —
the code is what this report describes, and the disagreement is called out.
