# Proposal — a folder's icon and colour, and a workspace's

- **Status:** proposed, not implemented
- **Date:** 2026-08-14

## What is there now

More than one might expect, which is why this is mostly wiring plus one new column.

- **`container.icon`** is already a per-row `text` column. The server seeds it from the type
  descriptor (`folder`, `file-text`, `heading`, `table`), and `PATCH /api/containers/:id` **already
  accepts** `icon` — `updateContainerRequestSchema` takes `title`, `icon`, `config`.
- **`sidebar/icons.ts`** resolves a lucide _name_ to a component at runtime, loading the ~1600-icon set
  as its own chunk. It already exports `iconsReady()` specifically for "a picker asking what icons
  exist".
- **A picker already exists**: `components/rail/IconPickerDialog.vue`, used by `ViewGroupButton.vue`.
  So **workspaces already have custom icons**; folders do not, though the column and the API do.
- **`view_group`** has `id, user_id, name, icon, pinned, open, sort_key, folder, layout,
last_active_at`, and its update schema takes `name`, `icon`, `pinned`, `open`, `folder`.
- **Colour exists nowhere.** The client is shadcn-vue on Tailwind 4 with an oklch token set in
  `index.css` (84 `oklch(...)` declarations, light and dark blocks, `--chart-1..5` among them).

So: **folder icons are a UI gap over an API that already exists**, and **colour is genuinely new for
both**.

## Proposal

### Part 1 — folder icons (no schema change, no API change)

Promote the picker and let a container use it.

- Move `components/rail/IconPickerDialog.vue` to `components/IconPickerDialog.vue`. It is not a rail
  component any more; nothing about it is workspace-specific.
- Sidebar context menu on a `directory` (and any structural container): **"Change icon…"**, opening
  the same dialog, plus **"Reset icon"** which sends `icon: null` and returns the row to its type's
  glyph. The `null`-means-default path is already how the column reads.
- `ContainerTree.vue` already renders `resolveIcon(descriptor.icon)`; it needs to prefer the row's own
  `icon` over the type descriptor's. Check whether that precedence is already in place — the row
  carries an `icon` today for mirrored types — and make it explicit either way.

That is the whole feature for icons. No migration, no new endpoint.

### Part 2 — colour (one column each, and a palette)

**Store a token name, never a hex value.** `color: "amber"`, not `#f59e0b`.

This is the one decision in this proposal worth arguing about, and the reason is the theme. A hex
chosen in light mode is wrong in dark mode — a colour that reads as a gentle label on white is a
glare on near-black, and the user picked it once, in one theme, possibly on someone else's shared
folder. A token is resolved per theme at render time, so the same choice stays legible in both. It
also keeps a fixed, coherent set: eight labels that look like one system beat sixteen million that do
not.

- **Schema:** `container.color text` and `view_group.color text`, both nullable, both meaning "no
  colour" when null. A `check` constraint is not worth it — an unknown name resolves to no colour,
  the same way an unknown icon name resolves to the fallback glyph.
- **Palette:** eight or so, named semantically-neutrally: `slate, red, amber, green, teal, blue,
violet, pink`. Defined as `--note-label-<name>` in `index.css`, once in the light block and once in
  the dark block, beside the existing tokens. Contrast is checked in both themes against the sidebar
  background, because these sit on `--sidebar` rather than on `--background`.
- **Protocol:** add `color: z.string().max(32).nullable().optional()` to
  `updateContainerRequestSchema` and to `viewGroupUpdateRequestSchema`, and to both DTOs.

**Where the colour lands, visually.** The **icon glyph**, not the row.

A tinted row background fights three things that already use background in the sidebar — hover,
selection, and the drop indicator — and a tree with six coloured rows reads as six alert states. A
coloured glyph is unmistakable at a glance, costs no background, and leaves every existing interaction
state intact. For a **workspace** the rail tile is the whole control and has no competing states, so
there the tile itself takes the colour; `RailFolder.markOf` already falls back to an initial letter
when a group has no icon, and a coloured letter tile is a real improvement on a grey one.

**One dialog, both properties.** "Change icon…" becomes an appearance popover: the icon grid, a row of
colour swatches, and a reset. Same component for a folder and for a workspace — they are the same two
questions.

### Part 3 — the question this raises

**A container's appearance is shared; a workspace's is not.**

`view_group` is per user by construction (`user_id`), so a workspace's icon and colour are private and
there is nothing to decide.

`container.icon` is a column on a row that other people can see. So if two users share a folder and one
colours it red, it is red for both — exactly like `title`, which is also global and also editable by
anyone with `edit`. **Recommendation: keep it global and consistent with the title.** A per-user
override means a `container_appearance (user_id, container_id, icon, color)` table, a join on every
tree read, and an answer to "why does this folder look different on your screen" — for a benefit
nobody has asked for yet. Worth writing down as the deliberate choice it is, so the first person who
wants per-user colours finds the reasoning rather than an oversight.

**No inheritance.** A colour is on the row that carries it; children do not tint. Inherited colour
sounds tidy and produces a sidebar where a folder's colour depends on where it was dropped.

## Consequences

**Icons ship almost immediately** — a moved component, a menu item, and a precedence check — and they
are what makes the chats proposal's migration invisible, since the "Chats" folder keeps its `sparkles`
glyph as an ordinary directory.

**Colour is additive and reversible.** Two nullable columns, a token block, and null everywhere means
today's appearance.

**The icon set is already chunked**, so the picker costs nothing on first paint; `iconsReady()` exists
for exactly this caller.

**Accessibility:** colour must never be the only carrier of meaning. It is decoration on a row that
still has its name and its glyph, and the default-chat-folder marker from the sibling proposal must
therefore _not_ be "the folder is green".

## Sequencing

1. Folder icons (no schema, no API) — small, and independently useful.
2. `color` columns + palette tokens + swatches in the same dialog, folders first.
3. Workspace colour, reusing all of it.

Steps 1 and 2 together are what the "Chats" folder needs to stop looking special once it stops being
special, so this pairs naturally with the other proposal rather than competing with it.
