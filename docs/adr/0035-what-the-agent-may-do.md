# 0035 — What the agent may do, and who says so

- **Status:** accepted
- **Date:** 2026-08-19

## Context

An audit of the agent's surface (2026-08-19) went through every plugin and found its authority
to be a single flat list: six platform-generic tools, no plugin verb reachable from any of them, and
no approval step anywhere. §8's hard limits — draft but never send, no internet — held **by absence**:
there is no send tool and no HTTP client in `agent/tools.ts`, so the model cannot reach either.

Absence is a fine guarantee while the tool list is six long and platform-generic. It stops being one
the moment the list is supposed to grow, which is what is being asked for now:

- the agent should read **everything** the user can read, not the three types the server happens to
  know how to textify;
- it should be able to do **most** of what a person can do to a container — create with real content,
  rename, move, copy, link, invoke a plugin's own capability;
- it must still never **send** a mail or a chat message, and never delete without being asked;
- and the user wants to choose, per conversation, whether edits happen or are offered.

Once a plugin's capabilities are reachable at all, "there is no tool for that" is no longer the answer
to "why can the agent not send this mail" — the mail plugin publishes `send`, and something has to
decide that the model may not have it. Two flags already exist for exactly this and are read by no
code: `capability.humanOnly` (protocol/plugins.ts) and `containerAction.confirm`. This record is about
turning them into a scale, and putting a person in the loop in the middle of it.

One invariant is **not** in question and is restated so nothing below is misread: the agent acts as
the user, through `requirePermission`, with no principal of its own (ADR 0009). Everything here is
about **intent** — whether this operation should happen at all — and nothing here grants authority the
user does not already have. An approved call that the ACL refuses is still refused.

## Options

### Where the classification lives

1. **A list in the agent.** `agent/tools.ts` names the operations it considers dangerous. Works for
   the six platform tools and collapses the moment a plugin publishes a verb the platform has never
   heard of: the mail plugin is the only thing that knows `send` puts a message on somebody else's
   server, and a list in the platform would have to be edited every time a plugin ships.
2. **Derived from the permission it needs.** `view` is safe, `edit` is not. Cheap, already present on
   every action — and wrong in both directions: `mediawiki.fetchEverything` declares `permission: "view"`
   and crawls a whole wiki, while `edit_container` appending a line to the user's own scratch note is
   the most ordinary thing the agent does.
3. **Declared by the plugin, per capability and per action.** The plugin is what knows. It costs a
   manifest field and a rule about what an omitted one means.

### What the classes are

1. **Two — allowed and forbidden.** Then "delete" has nowhere to sit: the user wants it possible and
   never silent, which is neither.
2. **Three — read, write, forbidden**, with the mode deciding whether writes ask. Then there is no way
   to say "this one asks _even in auto mode_", and emptying a folder in auto mode is one sentence away.
3. **Four**, splitting write into the ordinary and the ones that always stop.

### Where the mode lives

1. **Per user.** One switch in settings. Simple, and wrong in the obvious case: the same person wants
   auto while drafting in a scratch folder and ask while the agent is loose in a shared tree.
2. **Per chat, defaulting from a per-user setting**, switchable mid-conversation.
3. **Per tool call, chosen by the model.** The model asking for permission when it feels uncertain is
   not a guarantee, it is a preference.

## Decision

### Four risk classes, declared by the plugin

```
read      never asks.        Reads inside the user's ACL. No state changes anywhere.
write     asks in ask mode.  Ordinary creation and change of the user's own content.
confirm   asks in both modes. Cannot be auto-approved and cannot be stickied.
never     no tool, no dialog, no path. Not offered to the model at all.
```

`risk` goes on `capabilityDeclarationSchema` and `containerActionSchema`. It is **derived** when
absent, from what the manifests already say, so no existing manifest has to be rewritten to get a
defensible answer:

| Already in the manifest                      | Derived risk |
| -------------------------------------------- | ------------ |
| `humanOnly: true`                            | `never`      |
| a name whose verb is send-shaped (see below) | `never`      |
| a `confirm` string                           | `confirm`    |
| **nothing that says otherwise**              | `confirm`    |

`humanOnly` stays as the spelling of `never` for a capability, because it says the useful thing —
_a person must be the one who did this_ — and because the two manifests that carry it mean exactly
that. It is now read.

**`read` and `write` have to be declared; they are never derived.** The first draft of this table
derived `read` from `permission: "view"`, which is the very thing the option above rejects — and the
manifests say why within the hour: `rocketchat.refresh`, `rocketchat.stopFetching` and
`mediawiki.refresh` all declare `permission: "view"` and all three _do something_, one of them to
somebody else's server. A permission is a statement about who may ask, not about what happens.

So an operation nobody classified is `confirm`: it runs, and it stops to ask first, in both modes.
That is the only default that is wrong in the harmless direction — a plugin author who forgets gets a
dialog they did not want rather than a `send` the model reached in auto mode — and it puts the cost of
forgetting on the author instead of on the user. The first-party manifests declare all four classes
explicitly, so nothing in this repository relies on the default; it exists for the plugin that has not
been written yet.

### The mode is on the chat

`chat.mode: "auto" | "ask"`, seeded from `UserSettings.defaultAgentMode` (itself defaulting to `ask`),
changed from the chat's settings gear, and recorded on the chat rather than on the turn so that
switching it is a decision about **this conversation** and is visible when the conversation is
reopened. The matrix is small enough to state whole:

|          | `read` | `write` | `confirm` | `never`     |
| -------- | ------ | ------- | --------- | ----------- |
| **auto** | runs   | runs    | asks      | not offered |
| **ask**  | runs   | asks    | asks      | not offered |

### A grant is sticky per chat, per tool, and only for `write`

The approval dialog offers three answers: **Approve**, **Approve and stop asking for this in this
conversation**, and **Reject**. The second writes a row keyed by `(chat_id, tool)` and is offered only
for `write`. A `confirm` operation has no such button — that is the whole difference between the two
classes, and a "stop asking" that reached it would erase it in one click.

Grants are per chat because a conversation is the unit a person is paying attention to. A grant that
outlived the chat would be a preference nobody remembers setting.

### Rejection is an outcome, not an error

A refused call returns a `ToolOutcome` saying the user declined, exactly as a refused ACL check
returns one saying the permission was missing. The model reads it, adapts, and says so. Throwing would
end the turn on the one path where the user is present and engaged, which is the worst moment for the
conversation to stop.

An approval that is never answered is refused after ten minutes, with a different sentence. A turn
does not survive the process either way (ADR 0009); this is the same limit, made legible.

Approval requests go to **every socket of the user**, like a settled turn, and the first answer wins.
A person who asked from a second window must be able to answer there.

### Risk may escalate at call time, never fall

A tool declares a base risk and may raise it for a particular call. Two escalations are built in and
both come from the answer to "what did the user actually ask for":

- **Moving or renaming a container the agent did not create in this conversation** is `confirm`, not
  `write`. Rearranging a tree somebody else built is hard to notice and hard to undo, and the agent
  tidying its own output is neither.
- **Pulling more than the turn's budget from an external system** is `confirm`. See below.

There is no path in the other direction. A tool cannot decide a call is safer than its declaration.

### The rule that governs the outside world

§8 said "no internet access", meaning: the agent may not go looking. That is too blunt now, because a
mirror the user configured is not the internet — it is the user's own mailbox, their wiki, their chat
server, already connected, already syncing. The line moves to where it belongs:

> **The agent may pull from a system the user has already connected. It may never push to one.**

**Pull** is `write` when bounded and `confirm` when not: fetching one wiki page, checking a folder for
new mail, loading one more page of a room's history — these fill containers in the user's own tree
with more of what is already being mirrored. Fetching _every_ page of a wiki or a room back to its
first message is the same operation without a bound, and its manifest already carries the sentence to
ask with.

A bound that can be asked for repeatedly is not a bound, so a turn carries a **pull budget**: eight
bounded pulls, after which the ninth is `confirm` and says why. Without it, `history` in a loop is
`fetchAll` spelled slowly.

**Push** is `never`, in every mode, with no dialog: `mail.send`, `mail.sendInvitation`,
`rocketchat.send`, `rocketchat.startDirectMessage`, `rocketchat.react`, `rocketchat.edit`,
`contacts.sendInvitation`. Drafting stays open — a `mail-draft` and a `rocketchat-draft` are ordinary
containers and the agent creates and fills them like any other. The person presses send.

Two that look like reads and are not, and are therefore `never`:

- **`mail.read` and `rocketchat.read`** mark messages seen _on the remote server_. That is a push
  wearing a read's name, no agent task needs it, and "the assistant marked forty mails as read while
  looking something up" is invisible until somebody goes looking for an unread they remember.
- **`mail.loadImages`** fetches a message's remote images from whatever hosts the sender named. It
  reaches servers the user never connected to and tells each of them the mail was opened. It is the
  one fetch in the product that is a signal to a stranger.

### Never, in every mode

Beyond push: writing an ACL or sharing anything; installing, configuring, enabling or disabling a
plugin; issuing a service token; writing container secrets; and permanently purging a trashed
container. Soft delete is `confirm` — recoverable, and the user asked for it to be possible. Purge is
not recoverable and has no path.

### What this makes possible that was not

`create_container` and `edit_container` stop being markdown-only. A type's `agentSchema` — declared in
nine manifests since M9 and read by nobody — becomes the argument schema for the container's own
content and configuration, so the agent creates a calendar event **with a start time**, a table with
cells, a literature source from a BibTeX entry. ADR 0036 is the other half: how it reads them back.

Calendar guests turn out to need no new mechanism, because the split is already in the manifest and
was made on purpose. `calendar.createEvent` — the capability, which the mail plugin calls when it finds
an invitation — takes an `invitees` list. `calendar-event`'s **`agentSchema` does not**: it offers
title, start, end, allDay, location and notes, and stops. So the agent's own door into an event has no
guest list on it at all, which is the requested behaviour exactly, and it costs nothing to keep.

The capability is the other door, and it is classified by what it is asked to do: `calendar.createEvent`
is `write` without `invitees` and `confirm` with them — the first escalation of the two the registry
supports, and a good example of why escalation is per call rather than per operation. ADR 0029's own
reasoning holds either way: writing a list is not sending to it, and delivery
(`contacts.sendInvitation`) stays `never` in every mode.

## Consequences

The system prompt changes, because a model that is told it has no internet and then finds a tool that
fetches a wiki page will use neither well. §8's limit is restated as pull-not-push, and the mode is
named in the preamble: an agent in `ask` mode should say what it is about to do rather than doing it
and reporting.

**Every tool call now carries a declared class, which is worth as much as the gate.** The transcript
already shows what was called; it will now show what class it was, so "why did it ask about this and
not that" has an answer on screen rather than in a source file.

The classification is only as good as the manifests, so the two things that catch a manifest which
says nothing are worth naming. An undeclared operation is `confirm`, which means it asks rather than
runs — the cost of forgetting lands on the plugin author. And a **send-shaped verb** — the last
segment of the name beginning `send`, `post`, `invite`, `react`, `publish`, `reply` or `share` — is
`never` unless the manifest declares something lower explicitly, so a plugin that ships
`chat.sendMessage` and forgets is closed rather than merely noisy. On top of both,
`docs/agent/operations.md` lists every operation in the product with its class, so one classified
wrongly is visible in a diff rather than in an incident. None of it is a substitute for reviewing a
plugin, and third-party plugins are not in scope yet.

**Two things get harder.** A turn is no longer a pure function of the conversation: it may block on a
person, so the runtime holds state that ADR 0009 deliberately kept out of it, and "one running turn per
user" now sometimes means "one turn waiting for you". And auto mode is a real grant — the agent can
rename, move, copy and fill containers without a word — so the default is `ask`, and the switch says
what it means rather than being a checkbox called "auto".

Reversing the classes is a manifest migration and one module. Reversing the modes is a column. What
would be expensive to reverse is the pull/push line, because plugins will be written against it.
