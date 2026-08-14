# Proposal — one settings dialog for a workspace, one for a container

- **Status:** implemented 2026-08-15 — `client: one settings dialog for a workspace, one appearance dialog for a container`
- **Date:** 2026-08-14 (revised after review)

## What is there now

More than one might expect, which is why this is mostly wiring plus one new column.

- **`container.icon`** is already a per-row `text` column, and `PATCH /api/containers/:id` **already
  accepts** it — `updateContainerRequestSchema` takes `title`, `icon`, `config`.
- **`sidebar/icons.ts`** resolves a lucide _name_ to a component at runtime, loading the ~1600-icon set
  as its own chunk, and already exports `iconsReady()` for "a picker asking what icons exist".
- **A picker already exists**: `components/rail/IconPickerDialog.vue`, used by `ViewGroupButton.vue`.
  Workspaces already have custom icons; containers do not, though the column and the API do.
- **Renaming a workspace is already a dialog**, and `ViewGroupButton.vue:206` says why: "The rail is
  one icon wide; an `Input` in it would be about four characters of visible text, which is not a
  rename, it is a guess." So a workspace already opens a dialog to be renamed, and a _different_
  dialog to change its icon.
- **`view_group`** carries `name, icon, pinned, open, sort_key, folder, layout`, and its update schema
  already accepts `name`, `icon`, `pinned`, `open`, `folder`.
- **Colour exists nowhere.** The client is shadcn-vue on Tailwind 4 with an oklch token set in
  `index.css`.

## Proposal

### Part 1 — one **workspace settings** dialog

Fold the rename dialog and the icon picker into a single dialog, and add colour to it. The rail's
context menu gets one entry, **"Workspace settings…"**, instead of "Rename" and "Change icon".

It holds what the update schema already takes plus the new column: **name, icon, colour**, and — since
they are the same question about the same object — **folder** (which rail group it is filed under) and
**pinned**. One `PATCH /api/view-groups/:id` on save.

Nothing is lost: renaming still lands in a dialog, which is what it does today for a documented
reason.

### Part 2 — one **container settings** dialog, in the shell

Directory is a plugin (`dev.note.directory`), and the registry proves it: `builtIn` in `registry.ts` is
a **fallback map that installed plugins override by type**, so the descriptor actually in force for
`directory` — its label, its `folder` icon — comes from the plugin's manifest at runtime.

That is exactly why **the appearance dialog must not live in the directory plugin**:

- Appearance is **platform data**, not plugin data. `container.icon` (and the proposed `color`) are
  columns on `container`, written through the platform's own `PATCH`. A plugin only supplies the
  _default_ glyph for its type.
- The same dialog has to serve a table, a mail account, a calendar and a chat. Putting it in the
  directory plugin would mean every plugin re-implementing it, each slightly differently, each needing
  the same platform endpoint.
- The sidebar row, its context menu and its icon are drawn by the **shell** (`ContainerTree.vue`), not
  by the plugin. The plugin is not on screen at all for a collapsed folder.

**There is already a precedent for the shape:** `ConfigureContainerDialog.vue` is a shell dialog that
renders a **plugin-declared** JSON Schema through `lib/json-schema-form.ts`. So the shell already owns
"the dialog", and the plugin already owns "the fields".

So: one **"Settings…"** entry on any container row, opening one dialog with two sections.

| Section                                 | Comes from                                         | Shown when                      |
| --------------------------------------- | -------------------------------------------------- | ------------------------------- |
| **Appearance** — icon, colour, reset    | the platform (`container.icon`, `container.color`) | always, for every type          |
| **Configuration** — the plugin's fields | the type's `configSchema` in its manifest          | only when the type declares one |

For a directory that is one section, and it is the whole feature the request asks for. For a mail
account it is the appearance controls plus the fields the mail plugin already declares — which is
where the calendar setting from the sibling proposal lands, with no new dialog.

`IconPickerDialog.vue` moves out of `rail/` to `components/`, because nothing about it is
workspace-specific, and is embedded by both dialogs rather than opened from them.

### Part 3 — colour

**Store a token name, never a hex value.** `color: "amber"`, not `#f59e0b`.

A hex chosen in light mode is wrong in dark mode — a colour that reads as a gentle label on white is a
glare on near-black, and it may have been picked on a folder that is shared. A token is resolved per
theme at render time. It also keeps a fixed, coherent set: eight labels that look like one system beat
sixteen million that do not.

- **Schema:** `container.color text` and `view_group.color text`, nullable, null meaning "no colour".
  No `check` constraint — an unknown name resolves to no colour, exactly as an unknown icon name
  resolves to the fallback glyph.
- **Palette:** `slate, red, amber, green, teal, blue, violet, pink`, defined as `--note-label-<name>`
  in `index.css`, once in the light block and once in the dark. Contrast is checked against
  `--sidebar`, not `--background`, because that is what they sit on.
- **Protocol:** `color` added to `updateContainerRequestSchema`, `viewGroupUpdateRequestSchema` and
  both DTOs.

**Where the colour lands: the icon glyph, not the row.** Background in the sidebar is already spoken
for by hover, selection and the drop indicator, and a tree of tinted rows reads as a tree of alert
states. For a **workspace** the rail tile _is_ the control and has no competing states, so there the
tile takes the colour — which also upgrades `ViewGroupButton`'s grey initial-letter fallback for a
workspace with no icon.

### Part 4 — which icon wins

With per-type icons customisable too (see the plugin-settings proposal), three layers exist. Resolution
is most-specific-first:

1. **The row's own `container.icon`** — this folder, for everyone who can see it.
2. **The user's override for that _type_** — every mail message, for me.
3. **The type descriptor's icon**, from the manifest.

Worth writing down because layers 1 and 2 differ in _who they belong to_: a row icon is shared like a
title, a type override is a personal preference.

## Consequences

**A shared row's appearance is shared.** `container.icon` and `container.color` sit on a row other
people can see, so colouring a shared folder red colours it for everyone — exactly like `title`, which
is also global and editable by anyone with `edit`. **Recommendation: keep it global and consistent
with the title**, and let the per-_type_ override carry personal taste. A per-user override of a
specific row means an appearance table joined on every tree read, for a benefit nobody has asked for.

**A workspace's appearance is private** by construction (`view_group.user_id`), so nothing to decide
there.

**No inheritance.** A colour is on the row that carries it; children do not tint. Inherited colour
sounds tidy and produces a sidebar where a folder's colour depends on where it was dropped.

**Accessibility:** colour is never the only carrier of meaning. It decorates a row that still has its
name and its glyph — which is also why the default-chat-folder marker in the sibling proposal must not
be "the folder is green".

## Sequencing

1. **Workspace settings dialog** — merges two existing dialogs, adds nothing to the schema.
2. **Container settings dialog** with the Appearance section — no schema change, no new endpoint,
   since `icon` is already a column and already patchable.
3. **`color` columns, palette tokens, swatches** in both dialogs.

Steps 1 and 2 are what let the "Chats" folder stop looking special once it stops being special.
