# 0218 — A share from another app lands where its type says, and never sends

- **Status:** superseded by [0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-25
- **Follows:** [0211](0211-the-phone-runs-the-desktops-core.md) (the Android app),
  [0087](0087-opening-is-a-gesture-a-container-can-capture.md) (open capture)

## Context

Asked for: Note as a target in Android's share sheet, with a dialog in Note that chooses where the
shared thing goes, and an API by which a container type says whether it can be one. Examples given:
a new mail, the chat rooms, documents (add to), directories (add as a file).

## Decision

**Three hops, each doing what only it can.** Android hands an activity text and `content://` streams
that nothing else can read, so `MainActivity.receiveShare` copies the streams into the app's cache,
one directory per share, and tells the Node (`share` on stdin). The Node
(`packages/desktop/src/android/share.ts`) holds the share until the shell has placed or dropped it,
serves exactly its files at `/__native/share/<id>/<n>` behind the launch secret, and deletes the
directory after. The shell asks what is waiting when it boots (`note.shares`) — a share is often
what starts the app — and is told of one arriving while it is open (`note:share`).

**The type declares; its plugin places.** `containerTypeManifestSchema.share` is
`{ accepts: ["text" | "files"], label }`, which the dialog reads without loading anything, and
`ContainerTypeImpl.acceptShare(content, ctx)` does the work, headless, answering what to open. A
type offered in the dialog must have both. The picker is the shell's own `ContainerQuickPick`,
narrowed to those types.

| Type                 | What a share becomes                                                    | Opens        |
| -------------------- | ----------------------------------------------------------------------- | ------------ |
| `document`           | the text at the end, each file a file container embedded below it       | the page     |
| `directory`          | each file a file container; the text a new page titled by the subject   | the new page |
| `mail-account`       | a new draft in its Drafts, subject from the sharing app, files embedded | the draft    |
| `rocketchat-channel` | a draft in the room (its empty one if it has one), files embedded       | the room     |

`writeShared` in `@note/editor-document` is the one implementation of "a share lands in a text", for
every type whose body is a document; a draft's send already turns its embeds into attachments.

**Nothing is sent.** A room or a mail account gets a draft, addressed by nobody, which the person
reads over and sends. That is the line the agent is held to (CLAUDE.md §4.5) and it holds here for
the same reason: a share sheet is two taps from anywhere, and a message is not undone.

## Not done

- **The browser.** A web app manifest with `share_target` would give an installed web app the same
  entry for text and links; files need the service worker to take a POST. There is no manifest yet.
- **The desktop app.** Operating systems have no share sheet into a desktop app in the same sense;
  drag and drop and paste already cover it.
- **Other types.** The agent's chat (a new conversation seeded with the text) is the obvious next
  one; a person (`rocketchat-user`) would need a direct room made first.
