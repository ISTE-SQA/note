import "../style.css";

/**
 * The read-only half of the editor package, on its own entry point.
 *
 * `@note/editor-document` as a whole pulls in CodeMirror, which is right for anything that edits and
 * wrong for anything that only displays: the shell renders the agent's answers as markdown (§8.1) and
 * has no business shipping an editor to do it. Importing from `@note/editor-document/render` gets the
 * renderer and its stylesheet and nothing else.
 */
export { default as MarkdownView } from "./MarkdownView.vue";
export { renderBlocks, renderMarkdown, type RenderOptions } from "./nodes.js";
export { highlightsSettled } from "./CodeBlock.vue";
export { askForImagePreview, previewEventName, type PreviewEventDetail, type PreviewImage } from "../preview.js";
