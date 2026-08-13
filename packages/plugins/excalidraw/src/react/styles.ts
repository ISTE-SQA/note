import excalidrawCss from "@excalidraw/excalidraw/index.css?inline";
import overridesCss from "./theme.css?inline";

/**
 * Excalidraw's stylesheet, as one constructed sheet this plugin owns.
 *
 * Every other plugin lets its CSS be extracted into a file that the shell fetches and adopts into the
 * container's shadow root, and that would work here too — for the parts of the editor that are *in*
 * the shadow root. Excalidraw portals the rest: dialogs, the tooltip, and the popovers that hang off
 * the toolbar are appended to `document.body`, which no shadow root's stylesheet reaches. Those parts
 * came out as unstyled lists of buttons in the top-left corner of the window.
 *
 * So the sheet is built here instead, from the CSS as a string, and adopted into both places — the
 * document for what escapes, the plugin's own root for everything else. One object serves every open
 * drawing; adopting is by reference.
 *
 * It is safe to put in the document. Every rule in the file is under `.excalidraw`, apart from a dozen
 * of Excalidraw's own component classes and one `:root` block of `--zIndex-*` variables, none of which
 * collide with anything in the shell.
 */
let sheet: CSSStyleSheet | undefined;

function excalidrawSheet(): CSSStyleSheet {
    if (!sheet) {
        sheet = new CSSStyleSheet();
        // Ours after theirs: the overrides match Excalidraw's dark-theme specificity exactly, so the
        // order they are concatenated in is what decides.
        sheet.replaceSync(`${excalidrawCss}\n${overridesCss}`);
    }
    return sheet;
}

/** Adopts the editor's styles into a root, once. Safe to call for every drawing that opens. */
export function adoptEditorStyles(root: DocumentOrShadowRoot): void {
    const style = excalidrawSheet();
    if (!root.adoptedStyleSheets.includes(style)) {
        root.adoptedStyleSheets = [...root.adoptedStyleSheets, style];
    }
}
