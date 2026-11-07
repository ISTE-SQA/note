# 0231 — A slash command runs, and the form an app opens is a draft

- **Status:** accepted
- **Date:** 2026-11-07
- **Related:** [0025](0025-an-unsent-message-is-a-container.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md), [0230](0230-an-apps-message-is-drawn-from-a-whitelist-and-pressed-through-the-service.md)

## Context

In RocketChat's own client, `/poll Lunch?` is not a message. The client sees the slash, looks the word
up in the server's commands and calls `commands.run` with a `triggerId` of its own. An app's command
answers `{ success: true }` and nothing else over REST; what it actually does arrives on the account's
stream (`stream-notify-user` / `<uid>/uiInteraction`) as `{ type: "modal.open", triggerId, appId, view }`
— a UIKit **modal**, a view of `input` blocks with a submit button. A button inside it ("Add a choice")
is a `blockAction` aimed at the view, which the app answers in the HTTP reply with the form redrawn
(`modal.update`). Submitting is `viewSubmit` with `state[blockId][actionId]`, and only that makes the
poll. Measured on 8.9.0 against the official **Poll Plus** app (`RocketChat/rocket.chat.app-poll`),
installed on the local test server — see "Testing" below.

Note posted `/poll Lunch?` as text. ADR 0230 drew an app's _message_ and refused its modals ("continue in
RocketChat"). And the agent, which may draft and never send (ADR 0035), had no way to prepare a poll at
all — there was nothing to draft.

## Decision

**A draft that starts with a command the server has is a command, and the form its app opens is a draft
of its own — the whole of one, never a part — until it is submitted or thrown away.**

- **The commands are mirrored.** `commands.list` (minus `clientOnly` ones such as `/shrug`) is written
  onto the server container as `commands` with the settings pass. An app's description and parameter
  hint are resolved from `api/apps/languages`; a built-in's translation key is turned into words where
  it is words (`Ban_user_from_room`) and dropped where it is not (`Slash_Topic_Description`).
  `src/lib/commands.ts` reads the list and finds a command at the start of a text (`commandIn`); a word
  the server does not have stays text, as in RocketChat. **Only the first line is the command**, as in
  RocketChat — measured on 8.9.0, `/poll A?` ⏎ `/poll B?` runs one poll, "A?", and its client clears the
  rest without a word. Here the rest is kept as a message (`rest`), and the hint line says so.
- **`/` offers them.** At the very start of a message, `/` opens the composer's completion menu with the
  server's commands — name, what it takes, description — above the editor's own (`/table`, `/embed`),
  narrowing as the name is typed (`src/lib/command-complete.ts`). Picking one writes `/poll ` and the
  hint line below takes over. Nowhere else in the text: there it would be offering words, not a command.
- **Enter runs it.** The composer shows a line above the box naming the command and saying Enter opens
  its form or runs it; Send's label says "Run /poll". The `runCommand` RPC (on the room, so the platform
  asks for `edit`) opens a short-lived socket of its own (`service/surfaces.ts`) — signed in with the REST
  session and subscribed to `uiInteraction` and the account's ephemeral `message` stream **before** the
  REST call, because a stream event is not replayed — then runs the command and waits for its trigger.
  - A **modal** is read (`src/lib/surface.ts`, `readView`, same closed-vocabulary rules as ADR 0230) and
    becomes a draft's `form`. **A form is the whole of a draft:** when the command was all the draft
    said, the form takes its place (the composer empties its text); when more was written after it, the
    form goes into a new draft beside it — with the agent's `answers`, which were the form's — and the
    lines after the command stay where they were, a message.
  - **Nothing opened and nothing said**: the command did what it does; the draft is removed, as a sent
    message's is — or keeps the lines written after the command.
  - **Nothing opened, but the server said something** ("The username `x` doesn't exist"): the words are
    shown and the draft stays to be corrected.
- **The form is drawn over the room** (`CommandForm.vue`) and **closing it keeps it.** What is typed is
  written to the draft as `formValues`, once a pause. "Keep as draft", Escape or a click outside close
  the window. **In the box, a draft holding a form is drawn as that form**: one card — "Create a Poll ·
  Lunch?", Open, delete — instead of an editor, so there is nowhere to write beside it; Enter and Send
  open it. A draft holds at most one form because `form` is one value, and a draft that has both (from
  before this rule) is drawn as its form. It survives a reload, another window and another day. Discard
  in the window and delete on the card are the only ways to throw it away. Inputs: plain text
  (one line or several), single choice, radio, multi-choice and checkboxes; anything else is a marker
  saying "only in RocketChat".
- **Presses and the submit go through the service** (`formAction`, `submitForm`), checked against the
  view the draft **stored** — a press only on an element it drew, a submit only of fields it has
  (`viewState`), a choice only among its options — and sent to the app that view names. The window sends
  every field's current value, the app's initial values included, because an app relies on the client
  keeping the form's state across a redraw (the poll app redraws "Add a choice" without the question it
  had filled in from `/poll Lunch?`). The answer is a redrawn or second form (stored), a refusal by field
  (shown against the field, draft kept), or acceptance (draft removed, room read back).
- **A form opened from a button in a message** (ADR 0230's `view`) becomes a new draft in the room the
  same way, so it is filled in and kept like any other.
- **The agent drafts; a person runs and submits.** The agent drafts a form with `rocketchat.draftForm`
  (🟡, asks first) — never through `create_container`, whose `agentSchema` has no field for it — after
  `rocketchat.checkForm` (🟢), the same check without the write. Both check the command (one of the
  server's, an app's, one line) and the `answers` against the form as the server remembers it
  (`checkAnswers`): a field the form does not have, a choice it does not offer, a list for one text, or
  answers for a form nobody has opened here are refused with the reason and the form's fields; what fits
  is written **cleaned** — the fields' own keys, the options' own values. The draft is `command` (the
  line, `/poll Lunch?`) and `answers` (`{ field: value }`), and no content: the draft **is** the form, drawn as the same card as an opened one — "Create a Poll · Lunch?", Open, delete — and Open runs
  the command, so the app's form comes up with the answers in it. A draft from before `command`, whose
  text is nothing but an app's command line and which has `answers`, is read the same way
  (`draftedCommand`). And an **empty** box gives way to a draft that arrives after it, so the agent's
  form is what the box shows rather than a "2/2" behind a blank draft somebody once clicked into. `rocketchat.commands` (🟢, on a room)
  lists the server's commands and — for a command whose form somebody has opened — its fields, named
  `blockId/actionId` (`poll/option-0`), with their labels and options, and the form's buttons. The fields,
  not the view: `forms` on the server container is rewritten only when a form's shape changes. When the
  form opens, `matchAnswers` puts each answer into the field it names (by key, by `actionId`, by label or
  placeholder; a choice by its value or its words) and lists what matched nothing above the form. An answer for a field the form does not have yet is kept and filled in
  when it appears — the poll app's "Add a choice" adds `poll/option-2`, `poll/option-3`. Nothing a person
  typed is overridden. Running, pressing and submitting are RPC actions the manifest does not declare:
  no tool and no capability reaches them.
- **Not deferrable**, for ADR 0230's reason: offline, Submit and the form's buttons are disabled and say
  so; what is typed is still kept.

## Consequences

- `/poll` works in Note as it does in RocketChat, and an unsubmitted poll is a draft like a half-written
  message. Built-in commands (`/topic`, `/kick`, `/me`, `/leave`…) run too; RocketChat's own permission
  rules apply, and some refuse silently (`/topic` without `edit-room`) exactly as in its client.
- The agent can prepare a poll — question, options, mode — for a person to review in the real form and
  submit. It learns a form's fields only after somebody has opened that command's form once on that
  server; before that it can still name fields by label.
- A drafted answer for a menu in the form's row of settings (the poll's mode) is applied as a value, not
  as a press, so an app that redraws its form on that menu (the poll app removes the options for
  "1-to-5") redraws it only when the person touches the menu.
- Not drawn: contextual bars and banners (said, as before), `viewClosed` (closing keeps the draft, so the
  app is not told), date pickers and other inputs outside the list above, command previews
  (`providesPreview`, `/giphy`).
- An agent-drafted form is carried out when it is opened, with the form's own controls and never its
  submit (a modal's submit is the footer, not a block). A **menu** the agent set is pressed with that
  value, so an app that redraws on it does (the poll's "1-to-5" takes the options away) — once per menu
  and value per window, never one the person changed. A **numbered row** the answers run past
  (`poll/option-2` while `-1` is drawn) is grown with whichever button adds to it: the likeliest first
  ("add", "more", "new", or a word of the row), and a button whose press added no field is not tried
  again. It stops at a refusal, when nothing waits, at twenty presses, offline, or while anything else is
  in flight. Every press is a block action to the app on the RocketChat server, as it would be from
  RocketChat's client; it is the person's opening of the form that starts them. (First left out as a
  push on the person's behalf; the user wanted the drafted form whole, and any non-submit button fair
  game.)

### Testing

The whole round trip was tested against the official Poll Plus app on the local test RocketChat:
`test/fixtures/poll-modal.json` is what it sent, `test/surface.test.ts` and `test/forms.test.ts` replay
it, and `.measure/rc-poll-form.mjs` drives the composer, the form, "Add a choice", keep, reopen after a
fresh load, submit, and an agent-drafted form.

## History

- 2026-11-07 — written.
- 2026-11-07 — `/` at the start of a message lists the server's commands (the user asked for it on first
  use: typing `/poll` from memory is not discoverable).
- 2026-11-07 — no "Drafted by the assistant" marks on fields and no "N answers drafted" in the
  composer: the user found them noise. The answers are filled in; what has no field yet is still listed.
- 2026-11-07 — only the first line runs, measured against RocketChat's own client.
- 2026-11-07 — a form is the whole of a draft (the user: "a poll is the only part of the message"). A
  command that was the whole draft turns it into the form; one with more after it makes a new draft for
  the form and leaves the rest a message. The box draws a form draft as a card with Open and delete,
  replacing the row above the box.
- 2026-11-07 — the agent drafts a form as `command` + `answers` with no text, and it is drawn as the
  card before it is opened; an empty box gives way to a newer draft. Found by the user: the agent's poll
  showed as a text line, behind an empty draft.
- 2026-11-07 — the agent's answers are checked (the user: "an agent can't just specify incorrect
  stuff"): `rocketchat.checkForm` and `rocketchat.draftForm`, and `command`/`answers` leave the draft's
  `agentSchema`.
- 2026-11-07 — opening an agent-drafted form presses its one button for answers waiting on a numbered
  row, so a four-option poll opens with four options; then any button of the form, likeliest first, and
  the menus the agent set are pressed too.
