<script setup lang="ts">
import "reflect-metadata";
import { DiagramActionNotification, DiagramCloseNotification, DiagramOpenNotification } from "@hylimo/diagram-protocol";
import { createFitToScreenAction, DiagramServerProxy, ResetCanvasBoundsAction, TYPES } from "@hylimo/diagram-ui";
import type { Bounds, FontData } from "@hylimo/diagram-common";
import type { ActionHandlerRegistry, IActionDispatcher } from "sprotty";
import { RequestModelAction, type Action, type ActionMessage } from "sprotty-protocol";
import { onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef } from "vue";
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
    /** Whether the wheel is the page's until this diagram has been clicked. See {@link onWheel}. */
    wheelNeedsFocus: boolean;
    /** The editor holding the same document, for the undo a keypress over the picture asks for. */
    undo: () => boolean;
    redo: () => boolean;
    focusEditor: () => void;
    /**
     * Fit the diagram to the card, which is sized as a share of the page: an embed. See {@link fitNatural}.
     */
    naturalScale?: boolean;
}>();

/** The margin inside the card, in screen pixels. The card's ratio allows for it at 1:1, near enough. */
const NATURAL_PADDING = 16;

/**
 * **An embed fills its card**, and the card is what is sized: a share of the column, the same share on
 * every screen (`DiagramView`'s `embedBox`, `@note/ui/lib/embed-scale`).
 *
 * HyLiMo fits on every model with up to twice the zoom (`createFitToScreenAction`), and the card used
 * to be as wide as the column whatever was in it, so the size of the picture said how wide the screen
 * was. Pinning the zoom at 1 instead made it say nothing about the page — a third of it on a monitor,
 * nine tenths on a phone. Refitted here, after upstream's, with the card already the diagram's shape,
 * so the fit fills it; the cap only stops a runaway zoom while the card is still the placeholder.
 */
function fitNatural(): void {
    if (!props.naturalScale) {
        return;
    }
    setTimeout(() => {
        void dispatcher.value?.dispatch({
            kind: "fit",
            elementIds: [],
            padding: NATURAL_PADDING,
            maxZoom: 4,
            animate: false
        } as Action);
    }, 0);
}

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
        fitNatural();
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

/**
 * The one sentence that explains what just happened, shown only when it did.
 *
 * A gated wheel scrolls the page, which is what the reader wanted every time but one: the person who
 * meant to zoom the diagram gets no zoom and no reason. It says what to do, it is gone in a moment,
 * and a click both answers it and dismisses it.
 */
const hint = ref(false);
let hinted: ReturnType<typeof setTimeout> | undefined;

/**
 * **The wheel belongs to the page until somebody has asked this diagram for it.**
 *
 * HyLiMo's zoom listener answers every wheel event that reaches the canvas and calls
 * `preventDefault` on it, before it has decided whether it will zoom
 * (`@hylimo/diagram-ui`, `features/viewport/zoom.ts`). In a tab that is right — the pane does not
 * scroll, so the wheel has nothing else to do. In a paragraph it is not: a reader scrolling past an
 * embedded diagram has the page stop dead under the pointer and the picture zoom instead, and the
 * only way past a card as wide as the column is to aim the pointer at the margin beside it.
 *
 * So outside a tab the gesture is asked for once, by clicking the picture. `attach()` in
 * `lib/canvas.ts` focuses the canvas on `pointerdown`, which makes `:focus-within` exactly the
 * question worth asking: *has somebody put their hands on this diagram, and has nothing taken the
 * keyboard off it since*. A click is also what a person who wants to zoom does anyway, and a click
 * somewhere else in the page gives the wheel back with no gesture of its own.
 *
 * Capture-phase `stopPropagation` rather than a patched listener, because what has to be stopped is
 * somebody else's `preventDefault` — and this catches every consumer of a wheel event inside the
 * canvas without knowing which they are or where upstream binds them. An event that reaches no
 * listener keeps its default action, and the default action of a wheel is the page scrolling.
 * Scrolling *inside* the canvas is a default action too rather than a listener, so it is untouched.
 */
function onWheel(event: WheelEvent): void {
    const box = wrapper.value;
    if (!props.wheelNeedsFocus || box == null || box.matches(":focus-within")) {
        return;
    }
    event.stopPropagation();
    hint.value = true;
    clearTimeout(hinted);
    hinted = setTimeout(() => (hint.value = false), 1600);
}

/**
 * **Letting go puts the picture back.**
 *
 * The other half of the gate above, and the thing that makes it safe to hand a reader the wheel at
 * all. One flick of a mouse wheel is a zoom of about four in either direction, and a card two hundred
 * pixels tall has no room to show where the drawing went — so an embed somebody zoomed by accident,
 * or on purpose to read a label, would otherwise stay a field of grid dots on somebody else's page
 * for the rest of the session. Fit-to-screen exists (`Ctrl+Shift+F`) and no reader of a page will
 * ever find it.
 *
 * So a zoom in an embed is *an inspection*, not a setting: it lasts as long as the diagram is the
 * thing being handled, and clicking back into the prose restores the view the page was written with.
 * Nothing about the diagram itself changes — a fit is a viewport, not an edit — and in a tab, where
 * the wheel was never taken away, none of this applies.
 *
 * `focusout` fires when the focus merely moves *within* the canvas too — to the toolbox, or between
 * elements — so the check is `:focus-within` a tick later rather than the event itself. A window that
 * has lost the focus altogether is not somebody putting a diagram down, so alt-tab leaves it as it is.
 */
function restoreFit(): void {
    if (!props.wheelNeedsFocus) {
        return;
    }
    setTimeout(() => {
        const box = wrapper.value;
        if (box == null || box.matches(":focus-within") || !document.hasFocus()) {
            return;
        }
        if (props.naturalScale) {
            fitNatural();
        } else {
            void dispatcher.value?.dispatch(createFitToScreenAction(false));
        }
    }, 0);
}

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
        fitNatural();
    });
    observer.observe(wrapper.value!);
    disposers.push(() => observer.disconnect());
});

onBeforeUnmount(() => {
    clearTimeout(hinted);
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
    <div
        ref="wrapper"
        class="hylimo-canvas relative h-full min-h-0 overflow-hidden"
        @wheel.capture="onWheel"
        @focusin="hint = false"
        @focusout="restoreFit"
    >
        <div :id="canvas.widgetId" class="h-full" />

        <!--
            Over the picture rather than beside it, because the picture is what the gesture was aimed
            at — and out of the pointer's way, so the click it asks for lands on the diagram.
        -->
        <Transition leave-active-class="transition-opacity duration-200" leave-to-class="opacity-0">
            <div
                v-if="hint"
                class="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center"
                data-testid="hylimo-wheel-hint"
            >
                <p class="rounded-full border bg-popover px-3 py-1 text-[0.75rem] text-popover-foreground shadow-md">
                    Click the diagram to zoom
                </p>
            </div>
        </Transition>
    </div>
</template>
