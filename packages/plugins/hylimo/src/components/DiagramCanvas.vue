<script setup lang="ts">
import "reflect-metadata";
import { DiagramActionNotification, DiagramCloseNotification, DiagramOpenNotification } from "@hylimo/diagram-protocol";
import { DiagramServerProxy, ResetCanvasBoundsAction, TYPES } from "@hylimo/diagram-ui";
import type { Bounds, FontData } from "@hylimo/diagram-common";
import type { ActionHandlerRegistry, IActionDispatcher } from "sprotty";
import { RequestModelAction, type Action, type ActionMessage } from "sprotty-protocol";
import { onBeforeUnmount, onMounted, shallowRef, useTemplateRef } from "vue";
import { createShadowCanvas } from "../lib/canvas.js";
import { documentFonts } from "../lib/fonts.js";
import type { HylimoLanguageServer } from "../lib/language-server.js";

/**
 * The picture: HyLiMo's own sprotty canvas, wired to the shared language server.
 *
 * It draws and it edits — an element dragged here is not a view state, it is a change to the source,
 * which the server works out and sends back as a `workspace/applyEdit` that lands in the editor next
 * door (`lib/language-server.ts`). That is the whole of hybrid live modelling, and it is why this
 * component holds no model of its own: the document is the source, and this is a second window onto
 * it.
 *
 * What is not upstream's is in `lib/canvas.ts` — sprotty in a shadow root — and in the proxy below,
 * which is the seam between HyLiMo's diagram protocol and the one connection this page has.
 */

const props = defineProps<{
    server: HylimoLanguageServer;
    /** The shadow root this instance is mounted in; sprotty has to be told (see `lib/canvas.ts`). */
    root: ShadowRoot;
    /** The document URI this canvas shows. Also its client id: one canvas per open document. */
    uri: string;
    /** Whether this person may write. A reader still pans, zooms and selects; see `lib/canvas.ts`. */
    editable: boolean;
    /** The editor holding the same document, for the undo a keypress over the picture asks for. */
    undo: () => boolean;
    redo: () => boolean;
    focusEditor: () => void;
}>();

const emit = defineEmits<{
    /** The size the layout engine gave this diagram, in its own units. See {@link measure}. */
    natural: [{ width: number; height: number }];
}>();

/**
 * How big the diagram is, according to the thing that laid it out.
 *
 * A canvas fills the box it is given and fits the picture into it, which is the right behaviour in a
 * tab and no answer at all on a page: an embed has to *have* a height before anything is drawn, and
 * the only honest source for one is the diagram. `rootBounds` is HyLiMo's own extent of the whole
 * drawing — not sprotty's viewport, not the scaled SVG — so it is available before this component has
 * a box and does not change when the box does.
 *
 * Read off the wire rather than out of the model index, because it is wanted at exactly the moment
 * the model arrives and both `setModel` and `updateModel` carry it in the same field.
 */
function measure(action: Action): void {
    const message = action as {
        newRoot?: { rootBounds?: Bounds; fonts?: FontData[] };
        root?: { fonts?: FontData[] };
    };
    const size = message.newRoot?.rootBounds?.size;
    if (size !== undefined && size.width > 0 && size.height > 0) {
        emit("natural", { width: size.width, height: size.height });
    }
    // The model carries the subsetted fonts, and they have to be declared in the document rather than
    // in the SVG that names them (`lib/fonts.ts`). `newRoot` is the diagram — `setModel` and
    // `updateModel` both use that field — and `root` is the toolbox's preview, which is a second
    // diagram laid out on its own and therefore has a subset of its own.
    if (message.newRoot?.fonts !== undefined) {
        fonts.use("model", message.newRoot.fonts);
    }
    if (message.root?.fonts !== undefined) {
        fonts.use("preview", message.root.fonts);
    }
}

const fonts = documentFonts();
const wrapper = useTemplateRef<HTMLDivElement>("wrapper");
const canvas = createShadowCanvas(props.root, { readonly: !props.editable });
const dispatcher = shallowRef<IActionDispatcher>();
const disposers: (() => void)[] = [];

onMounted(() => {
    /**
     * Every diagram in the page shares one server, so a message has to say which diagram it is
     * about. HyLiMo's answer is a client id, and the document URI is already unique per mounted
     * view — a second view of the same container gets its own URI, so the two render independently
     * and neither steals the other's updates.
     */
    props.server.notify(DiagramOpenNotification.type, { clientId: props.uri, diagramUri: props.uri });

    class NoteDiagramServerProxy extends DiagramServerProxy {
        override clientId = props.uri;

        override initialize(registry: ActionHandlerRegistry): void {
            super.initialize(registry);
            disposers.push(
                props.server.on(DiagramActionNotification.type, (message) => {
                    if (message.clientId !== this.clientId) {
                        return;
                    }
                    measure(message.action);
                    this.messageReceived(message);
                })
            );
        }

        protected override sendMessage(message: ActionMessage): void {
            props.server.notify(DiagramActionNotification.type, message);
        }

        /**
         * Undo pressed over the picture is undo in the text, because there is only one document.
         *
         * The editor is focused first: an undo that took a change back and left the keyboard on the
         * canvas would send the next Ctrl-Z somewhere else again.
         */
        protected override handleUndo(): void {
            props.focusEditor();
            props.undo();
        }

        protected override handleRedo(): void {
            props.focusEditor();
            props.redo();
        }

        /**
         * A drag is one undo step already, so there is nothing to open and nothing to close.
         *
         * These two mark the start and the end of a graphical gesture, and HyLiMo's own editors use
         * them to suppress undo *stops*: Monaco pushes a stack element per edit, so a drag that sent
         * forty of them would take forty Ctrl-Zs to take back, and the fix is to stop it pushing
         * until the gesture ends.
         *
         * Loro's undo manager does not work that way. It merges consecutive commits from this peer
         * that fall within a merge interval — a second, by default — and the edits a drag produces
         * are one animation frame apart, so they arrive as one step without being told to. What the
         * interval cannot separate is a drag from typing that happened *immediately* before it: the
         * two merge, and one Ctrl-Z takes back both. That is the known cost of doing it this way, and
         * it is a smaller one than a second undo stack that could disagree with the CRDT's about
         * whose edit was whose.
         */
        protected override handleTransactionStart(): void {}

        protected override handleTransactionCommit(): void {}
    }

    canvas.container.bind(NoteDiagramServerProxy).toSelf().inSingletonScope();
    canvas.container.bind(TYPES.ModelSource).toService(NoteDiagramServerProxy);

    const actionDispatcher = canvas.container.get<IActionDispatcher>(TYPES.IActionDispatcher);
    dispatcher.value = actionDispatcher;
    void actionDispatcher.request(RequestModelAction.create()).then((response) => {
        void actionDispatcher.dispatch(response);
    });

    disposers.push(canvas.attach(wrapper.value!));

    /**
     * The canvas is laid out against its own box, and nothing tells sprotty when a pane is dragged
     * or a window resized — its own `resize` listener is on `window` and finds the canvas through
     * `document`, which cannot see into a shadow root. `ResetCanvasBoundsAction` is HyLiMo's answer,
     * and a `ResizeObserver` is what knows when to send it.
     */
    const observer = new ResizeObserver(() => {
        void actionDispatcher.dispatch({ kind: ResetCanvasBoundsAction.KIND } satisfies ResetCanvasBoundsAction);
    });
    observer.observe(wrapper.value!);
    disposers.push(() => observer.disconnect());
});

onBeforeUnmount(() => {
    fonts.dispose();
    props.server.notify(DiagramCloseNotification.type, props.uri);
    for (const dispose of disposers.splice(0)) {
        dispose();
    }
});
</script>

<template>
    <!--
        `hylimo-canvas` and deliberately **not** `hylimo`.

        `hylimo` is HyLiMo's own class, and the toolbox puts it on itself — so a rule written for this
        wrapper would also match the toolbox, which is inside it. That is not a style clash, it is a
        layout one: this element declares the `sprotty` container query, and a toolbox that is *also*
        a size container answers `60cqw` against its own 300px instead of the canvas's, so every tool
        button came out half size and the panel that opens under them measured zero. The palette below
        reaches the toolbox and the SVG by inheritance, which is all either of them needs.
    -->
    <div ref="wrapper" class="hylimo-canvas relative h-full min-h-0 overflow-hidden">
        <div :id="canvas.widgetId" class="h-full" />
    </div>
</template>
