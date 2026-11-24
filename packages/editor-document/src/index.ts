import "./style.css";

/**
 * The document editor core (`Note.md` §7.1, ADR 0001).
 *
 * Reused, not copied: mail compose, chat compose, wiki rendering and the agent's chat input all take
 * the same editor with a different set of options. Anything that is specific to *documents* — the
 * container type, its actions, its agent schemas — belongs to the document plugin, not here.
 */

export { default as NoteEditor } from "./editor/NoteEditor.vue";
export { default as MarkdownView } from "./render/MarkdownView.vue";
/** A page's headings beside it, following the scroll — the document's tab and a mirrored wiki page. */
export { default as OutlineFrame } from "./outline/OutlineFrame.vue";
/**
 * One container drawn inside something else, outside any markdown — what a mirrored message uses to
 * show the diagram an attachment was exported from. Same component the renderer mounts embeds with,
 * so an embed looks the same wherever it is drawn.
 */
export { default as EmbedHost } from "./render/EmbedHost.vue";
export { renderBlocks, type MentionRenderer, type RenderOptions } from "./render/nodes.js";
export { askForImagePreview, previewEventName, type PreviewEventDetail, type PreviewImage } from "./preview.js";
export { highlightsSettled } from "./render/CodeBlock.vue";

export { editorSetup, selectionTheme, type EditorSetupOptions } from "./editor/setup.js";
export { livePreview, type LivePreviewOptions } from "./editor/live-preview.js";
export { clipboard } from "./editor/clipboard.js";
/**
 * A text drag is the editor's, wherever in the host's box it lands. A host that draws a box bigger
 * than the editor in it — a table cell in a tall row — offers the box and takes the drop with these.
 */
export { dropPointAt, hideDropCaret, showDropCaret } from "./editor/drop-caret.js";
export { endTextDrag, isTextDrag, offerTextDrag, takeTextDrag, textDrag } from "./editor/text-drag.js";
export { announceBlockTaken, draggedContainer } from "./editor/block-move.js";
export {
    appendEmbed,
    appendEmbedToEditor,
    placeEmbedInEditor,
    type AppendEmbedOptions
} from "./editor/embed-placement.js";
export {
    endBlockDrop,
    offerBlockDrop,
    takeBlockDrop,
    containerCommands,
    containerDrop,
    containerFromDrag,
    isContainerDrag,
    isFileDrag,
    tableCommand,
    takeFilesAtEnd,
    type ContainerCommandOptions,
    type ContainerDropOptions
} from "./editor/containers.js";
export { dropEffectFor, dropModeOf } from "./editor/drop-mode.js";
export { firstTable, tableImport, type FoundTable } from "./editor/table-import.js";
export {
    containerUrl,
    exportEmbeds,
    exportSources,
    labelEmbeds,
    type ContainerLabel,
    type ExportOptions,
    type Outbound,
    type OutboundAttachment
} from "./editor/outbound.js";
export { outboundConfig, type OutboundConfig } from "./editor/outbound-facet.js";
export { editOnUp, sendOnEnter } from "./editor/submit.js";
/**
 * The little menu the editor draws for itself, offered to plugins that draw their own surfaces.
 *
 * Not a generosity — a *constraint*. A chat message and the message box under it are one screen, and
 * the box is this editor: a right-click on the transcript that opened something of a different size,
 * with different padding and a different hover, would read as two products stitched together. It is
 * also the only menu whose stylesheet is already inside every shadow root this editor is mounted in.
 */
export { closeMenu, openMenu, type MenuItem, type MenuPlacement } from "./editor/menu.js";
/**
 * The same menu's icons, for the places that draw its items themselves rather than through
 * `openMenu` — a phone's bottom sheet, where a menu at the pointer is the wrong shape. A `MenuItem`
 * names its icon out of this set, so a second drawing of one has no other way to resolve the name.
 */
export { iconSvg, type IconName } from "./editor/icons.js";
export { keyboardTools } from "./editor/keyboard-tools.js";
export {
    KEYBOARD_TARGET_EVENT,
    type KeyboardFormats,
    type KeyboardTarget,
    type KeyboardTool,
    type LineBlock,
    type PictureEmoji
} from "./editor/keyboard-target.js";
export { caretBlock, insertCodeBlock, insertDivider, lineBlockOf, toggleLineBlock } from "./editor/block-format.js";
export { embedResize } from "./editor/embed-resize.js";
export { useComposerResize, type ComposerResize } from "./editor/composer-resize.js";
export { blockDrag, draggableBlocks, type BlockDragOptions, type DraggableBlock } from "./editor/block-drag.js";
export { blockSource, type BlockSourceOptions } from "./editor/block-source.js";
export {
    slashCommands,
    completionSources,
    defaultSlashCommands,
    insert,
    CARET,
    type SlashCommand,
    type SlashResult
} from "./editor/slash.js";
export { emojiCompletions, hostEmoji, inLiteral } from "./editor/emoji-complete.js";
export { emojiUse } from "./emoji-usage.js";
export { matchMentions, mentionCompletions, mentions, type Mentionable } from "./editor/mention-complete.js";
export { CONTENT, documentText } from "./editor/collab.js";
export { writeShared } from "./share.js";
export { peerColorClass, presenceCarets } from "./editor/presence.js";
/**
 * The origin for a write that is setting a document up rather than changing it — making the text
 * container an editor has to bind to, filling a grid that has no rows yet. Kept off the undo stack,
 * because nobody typed it (ADR 0084).
 */
export { SETUP_ORIGIN } from "./editor/undo-scope.js";
export type { EmbedRenderer } from "./editor/widgets.js";
