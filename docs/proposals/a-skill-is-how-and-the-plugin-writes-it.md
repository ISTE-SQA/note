# Proposal — a skill is _how_, and whoever owns the thing writes it

- **Status:** implemented 2026-08-29 — `agent: a plugin can teach the assistant how` ([ADR 0093](../adr/0057-the-assistant-writes-workflows-and-learns-how-from-skills.md))
- **Date:** 2026-08-29
- **Follows:** [ADR 0035](../adr/0035-what-the-agent-may-do-and-where-it-is-asked.md) — what an operation is, and what
  decides whether it may run
- **Follows:** [ADR 0050](../adr/0050-the-assistant-remembers-in-a-summary-and-a-memory-document.md) — the precedent for prose in
  the system message, and its warning about length
- **Follows:** [ADR 0004](../adr/0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md) — a plugin's manifest is what it
  declares itself to be, and installing one is what trusts it
- **Opens:** the half of [ADR 0057](../adr/0057-the-assistant-writes-workflows-and-learns-how-from-skills.md) that ADR left
  open on purpose

## What was asked for

> the platform needs a skills concept — the skills are provided by plugins and explain how to do
> things. I noticed the agent had considerable issues with e.g. creating a workflow, as it first
> needed to look at examples to understand how stuff works.

Two claims, and they are the same claim from two ends. A plugin knows how its own feature is used and
has no way to say so. The agent, lacking that, reconstructs it — by reading somebody's existing
workflow and copying the shape out of it.

## What is there now

**The prompt already contains skills. They are hard-coded, and there is exactly one feature's worth.**
`packages/server/src/agent/prompt.ts` holds a fixed `instructions` string, and eight lines of it are
a recipe:

> Workflows:
> — A workflow is a graph of steps the platform runs by itself … Build one with `create_container`,
> then `list_workflow_steps` to see what steps exist and what each takes, then `write_workflow` to put
> the steps and the wires in. Do not describe a graph you could write: write it …

That paragraph is a skill in every respect but one: it lives in a platform file, so the only party who
can write one is us, and the only way to add a second is to make the sentence every conversation
begins with longer. `Remembering:` beneath it is the same thing again for `remember`. Mail, calendars,
tables, wikis and diagrams have none, and eleven plugins have no door through which to add one.

**Where a plugin has knowledge, it is patched in one sentence at a time, into the description of one
operation.** There is a paper trail of this being done and of it working, right up to its limit:

- `catalogue.ts` — the `analyze` step's description is two-thirds a warning: "`schema` is a JSON
  Schema, and every property in it becomes an output port to wire from — so asking for a field in the
  prompt and not in the schema gets you neither."
- `operations/workflows.ts` — `settable()` exists, with a comment recording why: "a model that could
  not see it asked for JSON in the prompt instead, wired `value.urgent`, and built a branch that could
  never fire."
- `prompt.ts` — `rootsBlock`'s comment records an agent that guessed `""`, then `"root"`, was told
  twice that an id must be a uuid, and gave up.

Each fix is right and each is bounded by its host. A description is attached to one operation, is sent
on every turn of every conversation whether or not that operation is ever called, and cannot say
anything about the operation _after_ it.

**The knowledge itself exists in the repository, addressed to people.** `packages/plugins/mail/manifest.ts`
is 22 KB, most of it doc comments explaining exactly the things the agent gets wrong — that a mail is
a conversation from the first one, that a draft belongs in a folder when there is no thread yet, that
`text` is the projection and not the MIME. `docs/agent/operations.md` is a reference for a reader with
a browser. None of it is in the model's reach.

**Every door is already built.** ADR 0057 opened the last one and said what it had settled: "The
knowledge was never the missing part; the door was." That was true on 2026-08-21, when both models
designed a correct five-step workflow in prose and had nowhere to put it. It is the other way round
now.

## What is missing

1. **A plugin cannot say anything to the agent that is not attached to a single operation.** There is
   no field in the manifest for it, at any level.
2. **Nothing can span operations.** Every recipe worth writing is a sequence — create the container,
   list the steps, write the graph, then say it is switched off — and a sequence is not a property of
   any one step in it.
3. **There is no worked example anywhere the agent can reach.** This is the reported symptom. Ports,
   template ids and the `write_workflow` argument shape are each individually documented and the
   assembled thing is not, so the cheapest way to see one assembled is to read a workflow a person
   made.
4. **Nothing is paid for on demand.** The system message is the only channel, and it is sent in full
   at the start of every conversation. Nineteen operations' descriptions cost the same on "what did I
   write about the budget" as on "build me a workflow".

## The shape

A **skill** is one named piece of procedural knowledge — _how to do a thing here_ — declared by
whoever owns the thing it is about, and read when it is wanted.

Three properties, and they are the whole design.

### 1. It is declared in the manifest, beside what it is about

`skills: []`, top-level on the plugin manifest, next to `triggers` and `containerTypes`. The platform
declares its own the same way, from `packages/server/src/agent/skills/`, through the same registry —
so the `Workflows:` paragraph leaves `prompt.ts` and becomes the first skill rather than staying a
special case that the mechanism has to be explained around.

| Field         | Required | What it is                                                                                  |
| ------------- | -------- | ------------------------------------------------------------------------------------------- |
| `id`          | yes      | Kebab-case, namespaced by the plugin at registration: `dev.note.mail/reply-to-a-mail`       |
| `name`        | yes      | Four words. What it is called in the transcript when it is read                             |
| `description` | yes      | **One line, and it says _when to use this_, not what it contains.** This is the index entry |
| `body`        | yes      | Markdown. Capped at 8 KB — see below                                                        |
| `when`        | no       | `{ containerTypes?, operations? }` — what this is about. Used to _order and mark_ the index |

The body is stored in the manifest rather than fetched as an asset, for two reasons. The manifest is
already fetched once at install, validated by zod and kept in the row, so a skill is versioned with
the plugin that wrote it and never re-fetched while a turn is in flight. And the asset proxy is
deliberately narrow — `packages/server/src/plugins/assets.ts` allowlists content types and markdown is
not among them, "so this route can never become a way to serve arbitrary markup from the platform's
own origin". Serving prose to a language model through a route hardened against serving prose is the
wrong end of that decision. The manifest cap is 512 KB; 8 KB a skill and, say, 20 skills a plugin fits
with room to spare.

### 2. Two levels: an index in the prompt, the body behind one operation

This is the trade `rootsBlock` and `memoryBlock` already make, in opposite directions, for good stated
reasons. The roots are handed over up front "because it is one short line that every second request
would otherwise spend a tool round on". The memory is kept short because "it is read at the start of
every conversation, and a long one crowds out the conversation itself."

A skill is both, so it is split at the join:

**Level 1 — `skillsBlock`**, one line per skill in the system message:

```
Things you can look up how to do. Read one before you start, when it is about what you have been
asked; each is a page of instructions written by whoever built the feature.
- note.core/build-a-workflow — Building or changing a workflow: the steps, the wires, and
  what to tell the user afterwards.
- dev.note.mail/reply-to-a-mail — Drafting a reply to a message, and where the draft goes.
- dev.note.table/put-rows-in-a-table — Adding or changing rows, and what a cell may contain.
```

Fifteen words each. Thirty skills is about 500 tokens against the roughly 1,050 `instructions` costs
today — and it is a ceiling, not a starting point; see _What it costs_.

**Level 2 — `read_skill(id)`**, a `read` operation like any other. It is in the registry, so it is
gated by the same classes, appears in the transcript as a collapsed row, and is available inside a
workflow's `agent` node without a second mechanism.

One operation, not two. A `list_skills` would spend a round fetching something already in the system
message. It is worth adding only if the index outgrows the block, and the cap exists so that it does
not.

**And one narrow automatic case.** `when.containerTypes` is _not_ used to inject a body. It is used to
mark the index line — `(this one is about what you are looking at)` — when a container of that type is
in the context block. A skill that loads itself is a longer prompt with extra steps; a skill that
raises its hand is the index doing its job.

### 3. It teaches. It does not permit.

This is the part to get right first, because it is the part that cannot be walked back.

**A skill grants nothing.** Every call still goes through `OperationRegistry.riskOf` and the approval
gate (ADR 0035), still through `scopedOperations` and the per-call check inside an `agent` node
(ADR 0055), and still through the one ACL guard. A skill that says "you may send mail" changes
nothing at all: `mail.send` is `humanOnly`, so it is not offered, and would be refused if asked for.
`scope.ts` says why in a sentence this proposal should not make less true — a system prompt "is a
_request_, and a request is not a permission model".

So the rules the skill mechanism has to carry are three:

- **A skill body may not restate a risk class, a permission or a limit.** Those are facts with one
  home each, and a second copy in a plugin's prose is a copy that will disagree. Reviewable at
  install: refuse a body matching `/\b(never|always) ask|without asking|you may (send|push)/i` is
  tempting and too clever; a documented rule plus the CI check in phase 3 is honest.
- **The body is fenced and attributed** in the prompt: `--- how to use Mail, from the Mail plugin ---`.
  A model that knows which sentences came from a plugin can weigh them against the platform's, which
  is the same reason `memoryBlock` says where its lines came from.
- **A skill is installed code.** Installing a plugin already means running its service and loading its
  bundle; prose is the least of what an install trusts. What must never happen is a skill body whose
  text comes from _user_ content or from a fetch at turn time — that would be an injection channel
  with a mail message on one end. Stored at install, versioned with the plugin, changed only by an
  upgrade.

## Decisions worth arguing about

**Where the body lives.** Manifest (chosen), asset, or a container in the tree. The container is
genuinely attractive later — a skill somebody can edit, in a `skill` container type, is how a person
teaches the agent their own conventions — and it is the wrong thing first, because a skill that a
person can edit and a skill that ships with a plugin have different trust, different versioning and
different failure modes. Ship the plugin's; the user's is phase 4 and a separate argument.

**How much goes in the prompt.** All bodies (rejected: it is the current problem, spelled with more
words), none (rejected: a skill nobody knows exists is never read — and this is exactly why the
existing knowledge in the manifests is inert), or the index. The index.

**Who may declare one.** Plugins and the platform, through one registry. Not container types: a skill
about mail spans `mail-account`, `mail-thread` and `mail-draft`, and hanging it off one of them would
make its author choose which.

**What a body is for.** Not a reference — the reference is `list_workflow_steps`, which is live and
cannot rot. A skill is the shape a reference cannot have: the order, the choices, the mistake that
looks right, and **one complete worked example**. That last is the whole of the reported complaint.

**Rot.** A skill naming `operate:create_container` is a skill that breaks silently when a step id
changes. Every id a skill mentions is checkable — the catalogue holds them — and a workflow skill's
worked example is checkable further than that: it can be fed through `build()` in a unit test, which
is the same function `write_workflow` calls. A skill whose example does not compile fails CI. This is
the strongest argument for keeping examples in a declared field rather than in prose in a description,
and it should be in phase 1 for the platform's own.

## The payoff, written out

What the first skill would contain — `note.core/build-a-workflow`, the case that prompted
this:

> **Building a workflow**
>
> A workflow is a graph the platform runs by itself. Four steps, in order:
>
> 1. `create_container` with `type: "workflow"` — in the folder the user names, or beside what it is
>    about.
> 2. `list_workflow_steps` with a `q` for each thing you mean to do. Which steps exist depends on what
>    is installed here; never write a step id you have not seen in the answer.
> 3. `write_workflow`. This **replaces** the whole graph, so read an existing one first if you are
>    changing it.
> 4. Tell the user where it is and that it is **off**. Only a person turns one on.
>
> A wire runs from an output port to an input port, both named exactly as `list_workflow_steps` names
> them. `after` and `done` are control wires: use them to order two steps that do not feed each other.
>
> Two things that look right and are not:
>
> - **`analyze` gets its output ports from its `schema`, not from its prompt.** Ask for a field in the
>   prompt and not in the schema and there is no port to wire from.
> - A step's `config` is what it _needs set_; anything a wire supplies can be left out. The `set:` line
>   in `list_workflow_steps` is that list.
>
> A whole one — "when mail arrives from my supervisor, summarise it and tell me":
>
> ```json
> {
>   "containerId": "…",
>   "steps": [
>     { "id": "arrived", "step": "trigger:mail.received", "config": { "from": "supervisor@example.org" } },
>     {
>       "id": "summarise",
>       "step": "analyze",
>       "config": {
>         "prompt": "Summarise this mail in two sentences and say whether it needs an answer today.",
>         "schema": {
>           "type": "object",
>           "properties": {
>             "summary": { "type": "string" },
>             "urgent": { "type": "boolean" }
>           }
>         }
>       }
>     },
>     { "id": "tell-me", "step": "notify" }
>   ],
>   "wires": [
>     { "from": "arrived", "fromPort": "text", "to": "summarise", "toPort": "text" },
>     { "from": "summarise", "fromPort": "summary", "to": "tell-me", "toPort": "body" },
>     { "from": "arrived", "fromPort": "subject", "to": "tell-me", "toPort": "title" },
>     { "from": "arrived", "fromPort": "container", "to": "tell-me", "toPort": "container" }
>   ]
> }
> ```
>
> `urgent` is in the schema because a later `branch` could read it — `condition: "value"` over a
> boolean. Leave it out of the schema and there is no wire, whatever the prompt asks for.

Every id in that is real and every port name is one `shapeOf` produces. It is about 300 tokens, it is
read only by a turn that is building a workflow, and it replaces two-to-four rounds of discovery — a
`list_workflow_steps` per guess, plus a `read_container` on somebody else's graph.

## What it costs

|                        |                                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| System message, always | ~500 tokens at 30 skills, against ~1,050 for `instructions` today. The `Workflows:` and `Remembering:` paragraphs leave it, so the first two skills are free |
| One more tool          | 19 → 20 operations                                                                                                                                           |
| A skill actually read  | One round, ~300–800 tokens, only on a turn that needs it                                                                                                     |
| Saved                  | The rounds currently spent reconstructing a shape from examples                                                                                              |

The index is the only unconditional cost and it is the one to watch. Cap it: 40 skills, ordered by
`when` relevance, and a plugin that declares 30 skills should be told at install that it has one
subject and should write one page about it.

## Phases

**Phases 1–3 are built** (ADR 0093). Phase 4 is not, and was left deliberately.

1. **The mechanism, platform-only.** `skillSchema` in `packages/protocol/src/plugins.ts`; a registry
   assembled per turn beside `buildRegistry`; `skillsBlock` in `prompt.ts`; `read_skill` in a new
   `operations/skills.ts`; the platform's own skills as markdown under
   `packages/server/src/agent/skills/`. The `Workflows:` and `Remembering:` paragraphs move out of
   `instructions` and become the first two. No plugin changes, and the reported problem is fixed by
   the end of it.
2. **Plugins declare.** `skills` on the manifest, validated at install. Four to write, all of which
   already exist as doc comments addressed to humans: mail (a reply, a draft, where each goes),
   calendar (an event and its guest list, and why the invitation is not yours to send), table (rows and
   what a cell may hold), mediawiki (mirror before you read).
3. **Relevance and the guard against rot.** `when`, the marked index line, and the CI check that every
   step id and operation name a skill mentions exists — plus, for a skill carrying a worked graph,
   `build()` over it in a unit test.
4. **A person's own skills.** A `skill` container type, editable, in their tree. Different trust,
   different argument, and it should be made on its own.

Phase 1 is the whole of what was reported. 2 is where the compounding is.

## The questions this left open, and how they were settled

- **A confined `agent` node loses skills** — settled by the narrow fix: `Operation.platformOnly`,
  declared by the operation and read only by `scope.ts`. `read_skill` and `list_workflow_steps` carry
  it, because both answer about the instance rather than about anybody's containers.
- **The `agent` node's prompt** gets the index, appended by `agentSystemPrompt`. It is the caller with
  nobody to ask and a fixed number of rounds, so a page read in round one is worth more there than
  anywhere else.
- **A deployment cannot override a plugin's page.** Still true, still probably right, and still worth
  revisiting alongside phase 4.

The original wording of the first two:

- **A confined `agent` node loses skills.** `scopedOperations` drops any operation with no
  container-valued argument, because it cannot be confined — which is right for `remember` and wrong
  for `read_skill`, an operation that reads no user data at all. The narrow fix is to let an operation
  declare that it touches nothing of the owner's; the cheap one is to name it. Neither is obviously
  right yet.
- **The `agent` node's prompt is built separately** (`agentSystemPrompt` in `runner.ts`) and has no
  roots block, no memory and no context. It should get the index — a node told to "file this invoice"
  needs the table plugin's page more than a chat does, because there is nobody to ask — but that is a
  second insertion point with a different length budget.
- **Does a skill belong to the plugin or to the deployment?** An admin who disagrees with a plugin's
  page has no way to override it. Probably right for now, and worth revisiting alongside phase 4.
