import { DOCUMENT_CONTENT } from "@note/plugin-api";
import type { LoroDoc, LoroText } from "loro-crdt";

/**
 * The document's text container. Everything — client, server, export — agrees on this one name.
 *
 * Re-exported from `@note/plugin-api` rather than spelled again: a plugin that stores prose without
 * an editor in sight needs the same name (`prose.ts`), and two constants that must be equal are one
 * constant with a second chance to be wrong.
 */
export const CONTENT = DOCUMENT_CONTENT;

/** The `LoroText` holding a document's markdown source, under {@link CONTENT}. */
export function documentText(doc: LoroDoc): LoroText {
    return doc.getText(CONTENT);
}
