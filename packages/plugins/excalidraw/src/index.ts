import DrawingPreview from "./views/DrawingPreview.vue";
import DrawingView from "./views/DrawingView.vue";
import { readElements, sceneToText } from "./lib/scene.js";
import { canvasFor } from "./lib/canvases.js";
import { importDrawing } from "./lib/import.js";
import { isElementLocator, searchDrawing } from "./lib/find.js";
import "./style.css";
import { manifest } from "../manifest.js";
import type { ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import type { Component } from "vue";

/**
 * The drawing container type (`Note.md` §7.4, D14).
 *
 * Excalidraw is used **unforked**: the published npm package, mounted as it ships, driven through the
 * imperative API it documents. What this plugin adds is everything around it — where the scene lives
 * (a Loro document, `src/scene.ts`), who else is on it (`src/presence.ts`), what a container dropped
 * on the canvas means (`src/embeds.ts`) and how it looks in a product that is not excalidraw.com
 * (`src/style.css`). Nothing here patches the editor, which is what makes upgrading it a version bump.
 */
const drawing: ContainerTypeImpl = {
    type: "excalidraw",

    /**
     * A canvas in a pane, a picture everywhere else. See `DrawingPreview.vue` for why an embed is not
     * a live editor: a canvas takes the wheel, and a page with one in it stops scrolling.
     */
    render(mode): Component {
        return mode === "full" ? DrawingView : DrawingPreview;
    },

    /**
     * A drawing dropped into a document is a picture of something that lives elsewhere, so it keeps
     * the shell's card: the title strip is what says whose drawing it is and how to open it — which is
     * also the only way to edit it from there.
     */
    embedChrome: "card",

    /**
     * A container dropped onto the canvas lands *on the canvas*, at the point it was dropped, rather
     * than splitting the pane. `DrawingView.vue` decides what it becomes — an embeddable element, or a
     * reference if shift was held or if embedding it would close a loop.
     */
    acceptsEmbeds: true,

    /**
     * `Ctrl+F` on a canvas: which element, not the fact that the drawing matched (ADR 0059).
     *
     * The type where the index's one row per container helps least — the words are somewhere in two
     * dimensions, and quite possibly outside the viewport. `lib/find.ts` names each hit by the thing
     * it is on, and `reveal` takes the canvas there.
     */
    search(ctx, request) {
        return searchDrawing(ctx, request, async () => {
            const handle = await ctx.document(ctx.containerId);
            await handle.ready;
            return readElements(handle.doc);
        });
    },

    /**
     * Scrolls to that element and selects it.
     *
     * `false` for a hit this type did not write, and for a drawing with no editor in this view — an
     * embedded drawing is a picture, so there is nothing to scroll and the shell opens a tab instead.
     */
    reveal(ctx, hit) {
        return isElementLocator(hit.locator) ? (canvasFor(ctx)?.select(hit.locator.elementId) ?? false) : false;
    },

    /** An `.excalidraw` file dropped on the sidebar, as this drawing (`lib/import.ts`). */
    importFile: importDrawing,

    /** The text projection (§5): everything written on the canvas, in z-order. */
    async toText(ctx) {
        const handle = await ctx.document(ctx.containerId);
        await handle.ready;
        return sceneToText(readElements(handle.doc));
    },

    async toExportable(): Promise<Component> {
        return DrawingPreview;
    }
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [drawing]
};

export default plugin;
