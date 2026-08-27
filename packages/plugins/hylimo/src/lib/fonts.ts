import { convertFontsToCssStyle, type FontData } from "@hylimo/diagram-common";

/**
 * The diagram's fonts, put where a font face is allowed to exist.
 *
 * ### Why this file exists
 *
 * HyLiMo subsets the fonts a diagram uses and sends them with the model, and its sprotty view renders
 * them as a `<style>` element **inside the SVG** — which is correct everywhere except here.
 * `@font-face` is defined by the CSS Fonts specification to be collected from the *document's* font
 * source; rules in a shadow tree are not part of it and are ignored. Every plugin in Note is drawn in
 * a shadow root (Note.md §2.4.1), so the faces were declared, ignored, and the diagram was drawn in
 * whatever the browser's default sans happens to be.
 *
 * It is a silent failure of exactly the kind a shadow root produces: the style element is there with
 * the right rules in it, `getComputedStyle` on the text reports the right family, and the picture is
 * simply in the wrong typeface. Nothing logs, nothing throws, and the same code on a page without a
 * shadow root is perfect — which is why HyLiMo's own website has never needed this.
 *
 * ### Why a sheet per canvas rather than a registry
 *
 * The obvious shape — a set of faces added as they are seen — leaks, and quickly. A subset's family
 * name is a hash of *the glyphs in it*, so every keystroke that introduces a letter the diagram did
 * not previously contain produces a new family, and a registry that only ever grows would hold one
 * font per keystroke for as long as the tab is open.
 *
 * So each canvas owns one constructed stylesheet, replaces its contents when the fonts change, and
 * takes it out of the document when it unmounts. What the document holds at any moment is the fonts
 * of the diagrams currently on screen, which is the smallest set that can be correct.
 *
 * A **constructed** sheet rather than a `<style>` in `head`: it is CSSOM, so it is not subject to
 * `style-src` (see `client/csp.ts`), it needs no element to clean up, and `replaceSync` on the same
 * object is how it is changed. Verified in a browser that a face adopted this way registers — this is
 * the one thing about `@font-face` in constructed sheets that used to be broken and no longer is.
 */

export interface FontSheet {
    /** Declares exactly these fonts, replacing whatever this sheet held before. */
    use(fonts: readonly FontData[]): void;
    /** Removes the sheet from the document. */
    dispose(): void;
}

export function documentFonts(): FontSheet {
    const sheet = new CSSStyleSheet();
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    /** The families currently declared, so an unchanged model does not re-parse a megabyte of base64. */
    let declared = "";

    return {
        use(fonts: readonly FontData[]): void {
            const key = fonts.map((font) => font.fontFamily).join(" ");
            if (key === declared) {
                return;
            }
            declared = key;
            sheet.replaceSync(convertFontsToCssStyle([...fonts]));
        },
        dispose(): void {
            document.adoptedStyleSheets = document.adoptedStyleSheets.filter((adopted) => adopted !== sheet);
        }
    };
}
