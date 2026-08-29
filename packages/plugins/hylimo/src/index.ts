import DiagramView from "./views/DiagramView.vue";
import { readSource } from "./lib/source.js";
import "./style.css";
import { manifest } from "../manifest.js";
import type { ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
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
     * diagram is not that: it does not pan on a wheel it has not been given, it has a definite size,
     * and — most of all — the thing that makes it worth having on a page is that it is *live*. So an
     * embed is the diagram — the picture alone, with no source pane and no button offering one: the
     * program behind it belongs to the tab it lives in, not to somebody else's prose.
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
     * A rendered diagram is what an export should contain, so the exportable is the view itself.
     *
     * The render service mounts this in a real browser (D13), which is what it takes: laying a
     * diagram out is the language server's job and the language server runs in a worker. A static
     * projection would mean a second layout engine that could disagree with the first.
     */
    async toExportable(): Promise<Component> {
        return DiagramView;
    }
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [diagram]
};

export default plugin;
