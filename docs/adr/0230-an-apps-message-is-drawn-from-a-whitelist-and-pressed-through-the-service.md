# 0230 — An app's message is drawn from a whitelist and pressed through the service

- **Status:** accepted
- **Date:** 2026-10-15
- **Related:** [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), [0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md)

## Context

RocketChat apps (the Apps-Engine: polls, stand-up bots, approvals) post ordinary messages with a
`blocks` array beside `msg`. The blocks are **UIKit**, a JSON vocabulary modelled on Slack's Block Kit
— `section`, `actions`, `context`, `divider`, `image`, `callout`, with buttons, `…` menus and selects
inside them. They are not HTML; RocketChat's own client draws them. Pressing one is
`POST /api/apps/ui.interaction/:appId` with
`{ type: "blockAction", actionId, triggerId, payload: { blockId, value }, container: { type: "message", id }, rid, mid }`
(read from 8.8.1's `useMessageBlockContextValue` and `ee/server/apps/communication/uikit.ts`). The app
usually answers by rewriting the message, which arrives over the realtime stream as an edit; it may
instead ask to open a modal, a contextual bar or a banner.

The mirror read `msg` and nothing else, so a poll — whose app usually leaves `msg` empty — arrived as a
message titled "(no text)" with nothing in it, in the transcript, in search and to the agent.

## Decision

**The blocks are stored, drawn from a closed vocabulary, and pressed through the service.**

- `src/lib/uikit.ts` is the one reader, shared by the service and the browser as `preview.ts` is.
  `readBlocks` turns whatever it is handed into our own types and never throws; what it does not draw
  (date pickers, multi-selects, inputs, call cards) becomes an `unsupported` marker carrying its words,
  and the row says "only in RocketChat" rather than silently showing less. Only `http(s)` URLs survive.
  Nothing an app wrote is ever markup: text is `plain_text` or RocketChat markdown through the same
  renderer as every message.
- The mirror stores the blocks in the message's configuration (`blocks`). A message with blocks is
  drawn **from its blocks alone**, as RocketChat's own client does (`RoomMessageContent` renders the
  text only when there are no blocks): the Poll app writes its question into `msg` as well as into its
  first section. The **body** is what the blocks say (`wordsOf`, `blocksText` — words only, no button
  labels), preceded by the message's text only when the blocks do not already contain it, so search,
  the agent, titles, previews and the `rocketchat.message` trigger read a poll's question once. A change in the blocks rewrites the body whether
  or not RocketChat called it an edit.
- Blocks over `BLOCKS_LIMIT` (32 000 characters of JSON) are not stored, and the message keeps its
  words. The blocks are rewritten on every vote; they are a value that is replaced and does not grow
  without bound, which ADR 0110 allows, and the limit is the bound.
- A press is the `interact` RPC on the **message** container, so the platform checks the caller may
  edit it, as for `react`. The service accepts it only if the stored blocks hold that element (and,
  for a menu, that choice), and the app it tells is the one the stored block names — never one the
  browser supplied. It reads the room back at once, as a send does.
- The app's refusal, and RocketChat's own error when the app is not installed, come back as
  `{ refused }` rather than as a thrown error, because the platform masks every service error as
  "refused that action" and the reason is the whole of what the person needs.
- **Modals, contextual bars and banners are not drawn.** An app that answers a press with one gets a
  toast telling the person to continue in RocketChat. `viewSubmit`/`viewClosed` are not implemented.
- An app's message shows no "edited" label: a poll is rewritten by its app on every vote.
- Pictures in blocks are **not loaded** (`img-src 'self'`, D4); their alt text is shown with a link a
  person may follow.

`interact` is not deferrable (ADR 0042): a vote cast days late against a poll that may have closed is
not the act somebody performed. It is a push (ADR 0035) and the agent has no way to reach it. Offline, the controls are disabled and one line under them says they need a connection, rather
than offering a click whose only answer is the shell's offline refusal.

### Who can rewrite what is pressed

"The app it tells is the one the stored block names" holds against an `edit` grantee because nobody but
the owner and the service may write a mirror's configuration: a message's `messageId` and `blocks`, a
room's `channelId`, are platform-protected ([0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md) §6). A form on a draft, which people
write, is protected by a seal instead ([0231](0231-a-slash-command-runs-and-an-apps-form-is-a-draft.md)) (security review 2026-12-14, H4).

## Consequences

- Polls and other app messages read and work in Note for the common case: in-message buttons, menus
  and selects. Anything an app does in a dialog still needs RocketChat.
- A message mirrored before this change gains its blocks only when RocketChat next touches it. A poll
  still in use is touched on every vote; a finished one keeps its old row until the room is imported
  again.
- Legacy `attachments[].actions` (pre-UIKit buttons) are not read.
- The dev RocketChat cannot run an app: its licence allows `privateApps: 0` and it has no network for
  the marketplace. Rendering and redraws were checked there with blocks posted through
  `chat.sendMessage` (which keeps them) and a re-broadcast through `chat.update`; the press was checked
  as far as RocketChat answering for an app that is not installed. A real app's round trip is untested.

## History

- 2026-10-15 — written.
- 2026-10-15 — controls disabled while offline.
- 2026-11-07 — a **modal** an app opens in answer to a press is no longer refused: it becomes a draft
  holding the form, drawn and submitted in Note ([0231](0231-a-slash-command-runs-and-an-apps-form-is-a-draft.md)).
  Contextual bars and banners are still said and not drawn. The dev RocketChat now runs the official
  poll app, so the round trip this ADR could not test is tested there.
- 2026-11-22 — `lead` removed: a poll drew its question twice, because the app puts it in `msg` too.
  Inline code inside blocks keeps its spaces, so a poll's bars line up as they do in RocketChat.
- 2026-12-15 — Pressed blocks come only from owner-and-service configuration (security review 2026-12-14, H4).
