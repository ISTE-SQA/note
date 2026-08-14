# Proposal — a chat is an ordinary container in an ordinary folder

- **Status:** implemented 2026-08-15 — `server: a chat lives in an ordinary folder`
- **Date:** 2026-08-14
- **Would supersede part of:** ADR 0009 (the agent chat is a container)

## What is there now

`chats` is a core container type of its own — `registry.ts:93` — declared `structural: true`,
`contains: ["chat"]`, `creatableIn: ["directory"]`. Its whole job is to be a folder that holds
conversations. Its own comment says as much: "A folder that collects conversations and then also holds
three documents and a spreadsheet is a directory that happens to be called Chats."

The constraint that makes it load-bearing is one line on the other type: **`chat` is
`creatableIn: ["chats"]`**. A chat can be created in nothing else, so every chat in the installation
must sit inside a `chats` container.

`ChatService.home()` (`agent/chats.ts:104`) finds the folder by _type_, not by name — the first child
of the user's private root whose type is `chats` — and creates one titled "Chats" on first use. So it
is already true that renaming the folder changes nothing, which is half of what this proposal wants.

Today: 3 `chats` rows, 17 `chat` rows.

## The problem

The type buys one thing — "a chat started from the agent panel has somewhere to go that is not the top
level of the sidebar" — and charges for it in three places:

- **A chat cannot live next to what it is about.** The `creatableIn` list forbids it, which is the
  thing being asked for here. A conversation about the Q3 rewrite belongs in the Q3 rewrite folder.
- **A second special folder cannot exist**, and a first one cannot be moved anywhere interesting: the
  type is found by scanning the private root's direct children, so a `chats` folder filed one level
  deeper is invisible to `home()` and a second one is simply never chosen.
- **It is a type for a preference.** Everything a `chats` container does, a `directory` does; the only
  thing it adds is "the agent panel puts new chats here", which is a per-user setting wearing the
  costume of a container type.

`directory` is already `contains: ["*"]`, so nothing about a folder needs to change to hold a chat.

## Proposal

**Delete the `chats` type. Keep the folder, make it an ordinary `directory`, and move "this is where
new chats go" into a per-user pointer at it.**

### 1. The type change

- `chat` becomes `creatableIn: ["directory"]` — any folder, which is what "arbitrary folders" means
  here. Not `["*"]`: a chat inside a table cell or a mail message is not a thing.
- The `chats` descriptor is removed from `builtIn`.

### 2. Where the pointer lives

There is **no per-user settings store at all** today — `user` has id, email, display name, role,
password hash, TOTP, `disabled_at`, and nothing else. So this feature has to open that door, and it is
worth opening it deliberately rather than adding one bespoke column.

**Recommendation: `user.settings jsonb not null default '{}'`,** validated by a zod schema in
`@note/protocol`, holding `{ defaultChatFolderId?: string }` to begin with.

| Option                             | Why not                                                                                                                                                                                                                                                                |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user.default_chat_folder_id uuid` | Solves exactly this and nothing else; the second preference adds a second column and the fifth is a migration per idea.                                                                                                                                                |
| A `user_setting` key/value table   | A table, a service and a cache for what is currently one field. Worth it later if settings grow structure; not worth it now.                                                                                                                                           |
| A flag in the folder's `config`    | `config` is opaque-to-the-platform plugin data (`container.config` is documented as "opaque to everything but the plugin that wrote it"), and finding the default would mean scanning the tree. It also makes a _user_ preference a property of a possibly-shared row. |

A jsonb column is one migration, no new service, and typed at the edge like every other DTO.

`user.settings` is for **platform** preferences — this pointer, and the per-user type-icon map in the
plugin-settings proposal. Per-user _plugin_ settings deliberately go to their own table there, so that
uninstalling a plugin takes them with it; a platform preference has nothing to be uninstalled by.

### 3. Resolution order when a chat is created

`ChatService.create` currently does `request.parentId ?? home()`. It becomes, in order:

1. **`request.parentId`**, when the caller named one — the sidebar's "New… → Chat" already passes the
   folder that was right-clicked, and an explicit choice always wins.
2. **The user's `defaultChatFolderId`**, if it still resolves: the row exists, is not trashed, is a
   `directory`, and the user has `edit` on it. Each of those can stop being true, so it is checked
   rather than trusted.
3. **First-use fallback:** create an ordinary `directory` titled "Chats" in the private root, set it as
   the user's default, and use it. This keeps today's good behaviour — the agent panel does not litter
   the top level — with no special type involved. Only the _pointer_ is special, and the folder is a
   folder from the moment it is made.

A stale pointer is cleared when it fails to resolve, so the fallback makes a fresh one rather than
failing a chat the user is trying to start.

### 4. Setting it

- Sidebar context menu on any `directory`: **"New chats go here"**, and **"Stop putting new chats
  here"** on the one that currently has it.
- The current default gets a marker in the tree. Not a second icon — the row is already tight — but
  the same treatment a pinned row gets, or a muted dot after the name.
- The agent panel's "new chat" keeps having no place in mind; it just asks the server, which now
  answers with the pointer instead of a type scan.

### 5. Migration

One migration, and it is small because the two types are structurally identical (`structural: true`,
one of them `contains: ["*"]` and the other a subset of it):

```
update container set type = 'directory', icon = coalesce(icon, 'sparkles') where type = 'chats';
-- then, per owner, settings.defaultChatFolderId = that row's id
```

Keeping `sparkles` as the row's own icon preserves how the folder looks today — the type descriptor
used to supply that glyph, and an ordinary directory would otherwise turn into a plain folder icon
overnight. That is only possible because `container.icon` already exists per row, which is also the
foundation of the sibling proposal.

**Ordering matters:** the type must disappear from the registry in the same release as the migration,
or a `chats` row briefly has a type nothing declares. `assertCreatableIn` and the client's
`container-types` store both read the registry, so a stale row would be unopenable and undeletable
through the tree.

## Consequences

**A chat goes anywhere a document goes.** Which is the point, and it also means "move this chat next
to the thing it is about" becomes an ordinary drag with no new code.

**One preference, many folders.** Nothing stops a user keeping five folders of chats; only one is the
one the panel writes to, and changing which is a menu item rather than a move.

**`chats` disappears from search facets and the "New…" menu**, which is a small user-visible loss of a
thing that was mostly furniture. The folder they know stays exactly where it was, with its name and its
icon.

**The first per-user setting exists**, and the next one — a default folder for uploads, a preferred
model, a default workspace — is a key in a column that is already there.

**ADR 0009 stays true.** A chat is still a container; this only changes what it is allowed to be a
child of.

## Open questions

- Should the default be **per user** or **per workspace**? Per workspace is tempting (chats from the
  "Support" workspace land in the support folder) and is more machinery: the pointer would move to
  `view_group`, and the agent panel would have to know which workspace it is in. Per user first; a
  workspace-level override is an additive change to the same resolution order.
- Should a chat be creatable inside **another chat**? No, but worth stating: `chat` keeps
  `contains: []`.
