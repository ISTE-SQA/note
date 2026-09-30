# 0221 — A dropped file becomes the type that can read it, and a folder becomes a directory

- **Status:** accepted
- **Date:** 2026-09-30
- **Related:** [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md), [0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md), [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)

## Context

Files dragged from the desktop onto the sidebar all became `file` containers, through the file
plugin's `file.create` capability. That is right for a PDF and wrong for the files people keep their
work in: a `notes.md` became an attachment to download and open elsewhere, when a document _is_
markdown (ADR 0001) and could have been the page itself. The same held for a HyLiMo diagram's `.hyl`
source and a scene saved from excalidraw.com, each of which is byte for byte what the corresponding
container type stores.

Three smaller faults sat in the same gesture:

- **A folder uploaded as a file**, and failed, because a folder has no bytes.
- **Any editable row took the drop**, including a drawing or a chat, and the server then refused
  "A File cannot be put inside a Drawing" after the upload had been asked for.
- **A drop of twenty files was twenty rows to delete by hand.** Plugin-made containers never reached
  the shell's undo stack.

The shell must go on not knowing which plugins exist (§2.5): the sidebar asks for `file.create` by name
and says so when nothing provides it.

## Options

- **A capability per type** (`document.fromFile`, …) looked up by the sidebar. Rejected: the shell
  would need a table of extensions to capability names, which is the knowledge of plugins it is not
  supposed to have.
- **One `file.import` capability that every type provides**, the shell calling `all()` and asking each.
  Rejected: every plugin would have to load and answer before a drop could be placed, and each would
  make its own container with its own title and cleanup.
- **The type declares what it is made from, and the shell makes the container** — chosen.

## Decision

**A container type declares `imports: { extensions }` in its manifest, and implements
`importFile(file, ctx)`.** Extensions and not MIME types, because the type a browser reports for a
dropped file is the desktop's guess, and `.hyl` or `.excalidraw` is a type no desktop has heard of. The
longest extension that matches wins, so a type may one day claim `.excalidraw.svg` apart from `.svg`.

The shell (`components/sidebar/uploads.ts`) does everything else, the same for every type:

1. **Chooses** the type among loaded plugins with an `importFile` whose type may go in the target
   (`canContain`). None matches → `file.create`, as before.
2. **Creates** the container, titled after the file without its extension, and places it in the tree.
3. **Calls `importFile`** on a headless context for the new, empty container
   (`state/plugins.ts`, `importInto`), the same way a share is placed.
4. **On a throw, trashes the container and keeps the file as a `file`.** A file this type turns out not
   to read (an `.excalidraw` that is not JSON) is not lost, and no empty page is left behind.

Today: document takes `.md`, `.markdown` and `.txt`; hylimo takes `.hyl` and `.hylimo`; excalidraw takes
`.excalidraw`, read with Excalidraw's own `loadFromBlob`. That loader migrates older scenes and
assigns the fractional indices a pre-0.17 file lacks, and without them `readElements` would scramble
the z-order. Pictures in a scene go to object storage like any other picture on the canvas.
`readTextFile` in `@note/plugin-api` is the shared reading of a text file. It makes line endings
`\n`, drops a BOM, and refuses a file with NUL bytes so that it is kept as a file.

**A folder is a directory, walked with `webkitGetAsEntry`.** Contents are in name order (`2` before
`10`). Hidden entries _inside_ a folder (`.git`, `.obsidian`, `.DS_Store`) are left behind, while a
dotfile dragged on its own is taken. Where a directory may not go, the folder's contents land in the
target itself. More than 200 files ask first.

**Files go where files may go.** A row that cannot hold a `file`, or a link, sends the drop to the
container it is in, and the ring is drawn on that container wherever it is shown. This matches what a
file dropped onto a file means in any desktop file manager.

**A drop is one step on the shell's undo stack** (`recordAdded`), naming only what landed directly in
the target. Undo trashes it and redo restores it from the trash, without reading the desktop again.

**The drop waits for the plugin load pass to finish, unbounded** (`importingTypes`). A drop in the
first seconds after opening the app otherwise arrived before the plugins had loaded: a `.hyl` became a
file, and with the file plugin not there yet either, the PDFs beside it were refused.
`whenPluginsSettled` gives up after four seconds for fear of a plugin waiting inside its own
activation. Nothing inside the pass drops files, so this does not.

## Consequences

- A type becomes droppable with one manifest line and one function. It never creates, titles or
  cleans up a container itself.
- An imported markdown file's pipe tables stay pipes until the page is opened and focused, because
  `table-import.ts` converts only in an editor somebody holds. Reading a table needs the table plugin
  and a focused editor, and a headless import has neither.
- Relative links in a dropped vault (`![](img/a.png)`, `[[Other page]]`) are left as written. The
  folder structure arrives, but the references between its files are not rewritten to embeds.
- A drop through the Android share sheet is unchanged. It goes to `acceptShare` (ADR 0211), which
  places content into a container somebody chose, not beside it.

## History

- 2026-09-30 — Written with the change it describes.
