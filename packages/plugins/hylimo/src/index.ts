import DiagramExport from "./views/DiagramExport.vue";
import DiagramView from "./views/DiagramView.vue";
import { readSource, writeSource } from "./lib/source.js";
import "./style.css";
import { manifest } from "../manifest.js";
import { readTextFile, type ContainerTypeImpl, type NotePlugin } from "@note/plugin-api";
import { IMAGE_SVG, defaultExportOffers, type ExportOffer } from "@note/protocol";
import type { Component } from "vue";

/**
 * The HyLiMo container type: a diagram that is a program (`manifest.ts`).
 *
 * HyLiMo is used **unforked** — the published alpha, driven through the protocols it documents. What
 * this plugin adds is everything around it: where the source lives (a Loro text container,
 * `lib/source.ts`), how one language server serves every diagram in the page and starts only when
 * one does (`lib/language-server.ts`), how sprotty survives a shadow root (`lib/canvas.ts`), and how
 * HyLiMo's Monarch grammar runs under CodeMirror instead of Monaco (`lib/monarch.ts`). Nothing here
 * patches the language, the layout engine or the diagram UI, which is what makes upgrading it a
 * version bump.
 */
const diagram: ContainerTypeImpl = {
    type: "hylimo",

    /**
     * The same view everywhere, and deliberately so.
     *
     * A drawing embedded in a page is a picture of something that lives elsewhere
     * (`plugin-excalidraw`), because a canvas that takes the wheel stops the page scrolling. A HyLiMo
     * diagram does not have to be, because outside a tab the wheel is the page's until somebody
     * clicks the picture (`DiagramCanvas.vue`) — and it has a definite size, and, most of all, the
     * thing that makes it worth having on a page is that it is *live*. So an embed is the diagram —
     * the picture alone, with no source pane and no button offering one: the program behind it
     * belongs to the tab it lives in, not to somebody else's prose.
     */
    render(): Component {
        return DiagramView;
    },

    /** A diagram is somebody else's object on the page it appears on, so it keeps the shell's card. */
    embedChrome: "card",

    /**
     * Nothing is dropped *into* a diagram. What is in one is written in its own source; a container
     * dragged onto the canvas has nowhere to go, so the pane keeps its ordinary meaning and the drop
     * opens a tab.
     */
    acceptsEmbeds: false,

    /**
     * The text projection, in the browser, for the same reason it exists on the server: the source
     * *is* the diagram.
     *
     * The server's answer is the one that counts — `GET /api/containers/:id/text` goes to this
     * plugin's service (ADR 0036), which reads the same container out of the same document. This is
     * here because the contract in `Note.md` §5 asks a declared type for one, and because the two
     * agreeing is worth being able to check: they are the same function, over the same schema, in
     * `lib/source.ts`.
     */
    async toText(ctx) {
        const handle = await ctx.document(ctx.containerId);
        await handle.ready;
        return readSource(handle.doc);
    },

    /**
     * A `.hyl` dropped on the sidebar — a diagram written in HyLiMo's own editor, or checked in beside
     * the code it describes — as this diagram's source (the manifest's `imports`). The file *is* the
     * diagram, so there is nothing to read out of it but the text.
     */
    async importFile(file, ctx) {
        const source = await readTextFile(file);
        const handle = await ctx.document(ctx.containerId);
        await handle.ready;
        writeSource(handle.doc, source);
        handle.doc.commit();
    },

    /**
     * A rendered diagram is what an export should contain, so the exportable is the view itself —
     * wrapped, so that it closes the source pane and reports readiness (`DiagramExport.vue`).
     *
     * The render service mounts this in a real browser (D13), which is what it takes: laying a
     * diagram out is the language server's job and the language server runs in a worker. A static
     * projection would mean a second layout engine that could disagree with the first.
     */
    async toExportable(): Promise<Component> {
        return DiagramExport;
    },

    /**
     * **SVG, and then the two the render service makes** (§5.2).
     *
     * The SVG was refused for months, everywhere, by `render-service/src/renderer.ts` — Chromium
     * rasterises or paginates and has no third mode, and digging an `<svg>` out of a page where every
     * plugin draws inside a shadow root would have been a guess about which element is the drawing.
     * That refusal was the right answer while nothing could produce one. This type can: the picture
     * *is* an SVG, painted by the layout engine, and this plugin knows which element it is because it
     * mounted it.
     *
     * First, because a diagram is a drawing and a drawing should leave as vectors wherever anything
     * will take them. PDF second — Chromium keeps the vectors through `page.pdf`, so a printed diagram
     * is still a diagram rather than a photograph of one — and the picture last, for the destinations
     * that only preview images.
     */
    async exportFormats(): Promise<ExportOffer[]> {
        return [
            { mimeType: IMAGE_SVG, via: "type", extension: "svg", label: "Vector drawing (SVG)" },
            ...defaultExportOffers
        ];
    },

    /**
     * The drawn diagram, serialised.
     *
     * `view.mount()` rather than a layout of our own, which is the same decision `toExportable` makes
     * and for the same reason: laying a diagram out is the language server's job, it runs in a worker,
     * and a second engine here could disagree with the one every reader sees. So the export page draws
     * the diagram exactly as it would for a PNG, and this takes the element instead of photographing
     * it.
     *
     * What comes out stands alone. The colours are already `#rrggbb` (`lib/theme.ts` normalises the
     * shell's `oklch()` tokens through the browser's own parser for precisely this reason), and
     * HyLiMo's own view puts the subsetted fonts in a `<style>` **inside** the SVG — which is the one
     * place `@font-face` does not work in a shadow root (`lib/fonts.ts` is the workaround for that)
     * and exactly the right place for a file somebody opens in Inkscape.
     */
    async toExportBytes(_ctx, _mimeType, view): Promise<Blob> {
        const root = await view.mount();
        // Scoped twice, and both halves earn their place. A bare `querySelector("svg")` finds the
        // **first** `<svg>` in the root, which is a lucide chevron on one of the toolbox's buttons —
        // a 271-byte file of a right-pointing arrow, exported as somebody's class diagram. `.hylimo`
        // is the class HyLiMo's own view puts on the drawing, and `.hylimo-canvas` is the wrapper this
        // plugin puts around it, so the pair says "the drawing, in the canvas" rather than "an svg".
        const svg = root.querySelector<SVGSVGElement>(".hylimo-canvas svg.hylimo");
        if (!svg) {
            throw new Error("This diagram has not been drawn, so there is no SVG to export.");
        }
        const copy = svg.cloneNode(true) as SVGSVGElement;
        // The namespaces are implicit on an element a browser parsed and absent from a serialised
        // fragment of one, so a file without them is XML that no viewer recognises as a drawing.
        copy.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        copy.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");
        // On the page this element is sized by CSS and has neither `width`, `height` nor `viewBox`;
        // in a file there is no CSS, and a drawing with no intrinsic size opens at whatever a viewer
        // guesses. The box it was actually drawn at is the honest answer and matches what a PNG of
        // the same diagram would contain, down to the fit the canvas applied.
        const box = svg.getBoundingClientRect();
        if (!copy.hasAttribute("viewBox") && box.width > 0 && box.height > 0) {
            copy.setAttribute("width", String(Math.round(box.width)));
            copy.setAttribute("height", String(Math.round(box.height)));
            copy.setAttribute("viewBox", `0 0 ${Math.round(box.width)} ${Math.round(box.height)}`);
        }
        const markup = new XMLSerializer().serializeToString(copy);
        return new Blob([`<?xml version="1.0" encoding="UTF-8"?>\n${markup}`], { type: IMAGE_SVG });
    }
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [diagram]
};

export default plugin;
