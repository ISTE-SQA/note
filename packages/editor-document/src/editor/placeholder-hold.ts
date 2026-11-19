import { Facet } from "@codemirror/state";

/**
 * Whether something drawn on an empty page means the page's hint should not be shown.
 *
 * A paste still uploading into an empty page is drawn above its first line (`UploadingWidget`), and
 * the hint under the picture of it would say the page is empty when it is not. `containers.ts` says so
 * from its own state, and `placeholderLine` reads it.
 *
 * It was `.cm-content:has(.cm-note-uploading) .cm-placeholder-line::before`, and a `:has()` on the
 * content is a selector every mutation inside it re-evaluates, restyling every line that wears the
 * class. Text the browser inserts itself — dictation, or any multi-line `insertText` — splits the
 * placeholder line natively, and each new line copies its class until CodeMirror draws again: 400
 * lines took 18 s, almost all of it style recalculation (2026-11-19).
 */
export const placeholderHeld = Facet.define<boolean, boolean>({
    combine: (values) => values.some(Boolean)
});
