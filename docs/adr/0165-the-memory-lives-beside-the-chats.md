# 0165 — The memory lives beside the chats

- **Status:** superseded by [0050](0050-the-assistant-remembers-in-a-summary-and-a-memory-document.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-15
- **Amends:** [0050](0050-what-the-assistant-remembers.md) (where the `Memory` document is made)

## Context

ADR 0050 made the assistant's memory an ordinary document, `Memory`, in the user's private root. The
root is the top level of the sidebar, and it is where a person keeps what they work on. A document
the assistant made for itself sitting among those is clutter, and the natural place to look for it is
beside the conversations it came out of.

Investigating that turned up why people also saw **two** `Chats` folders. The chat toolbar moved from
the shell into the chat plugin on 2026-08-20. The plugin writes the "where new chats go" choice through
`core.preferences.set`, and the shell only passes on the keys a manifest names under
`platform.preferences`. The chat manifest named none. So the choice was dropped with a console warning,
the toolbar still said "New chats go to …", and the first chat found no pointer and made a folder called
`Chats` next to the one the user had picked. `defaultAgentMode` was lost the same way.

## Decision

- **A new memory document is made in the chat folder** (`ChatService.home`): the user's chosen folder,
  or the `Chats` folder made on first use.
- **Unless somebody else reaches that folder.** A chat folder can be any folder, and a share travels
  down the tree. A memory in a shared folder would be readable by the people it is shared with, and
  with `edit` they could change what somebody else's assistant is told on every turn. If the folder has
  a grant on it or above it, the memory goes in the private root, as before.
- **Placement is decided once, when the document is made.** The document is still found by its pointer
  (`memoryContainerId`), so moving it anywhere in the user's tree afterwards keeps it working, and an
  existing memory is not moved when the chat folder changes.
- **`home` adopts a `Chats` folder already at the top of the tree** before making one. An absent or
  stale pointer is not proof there is no folder, and the old behaviour made a new one every time.
- **The chat manifest declares `defaultChatFolderId` and `defaultAgentMode`.**
- **`core.preferences.set` rejects an undeclared key** instead of filtering it with a warning, so a
  caller cannot report success for a write that never happened.
- **`manifests.test.ts` checks that every preference a plugin's source uses is declared.**

## Consequences

A user who picks a shared folder for chats gets their memory in the root and not beside the chats.
That is inconsistent, and deliberate: moving the memory somewhere others can read is something only
the owner should decide, by moving it.

Remembering something for the first time can now also make the `Chats` folder, if the user has never
had one. That folder is where their first chat would have gone anyway.

Adopting an existing folder is by title and type at the root. A folder the user made and happened to
call `Chats` is adopted too, which is what they would expect.

Existing memory documents stay where they are.
