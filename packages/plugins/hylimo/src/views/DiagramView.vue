<script setup lang="ts">
import type { EditorConfig } from "@hylimo/diagram-protocol";
import { PublishDocumentRevealNotification, UpdateEditorConfigNotification } from "@hylimo/diagram-protocol";
import type { ContainerContext, DocumentHandle } from "@note/plugin-api";
import { permissionAtLeast } from "@note/protocol";
import { Button } from "@note/ui/button";
import type { EditorView } from "@codemirror/view";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";
import DiagramCanvas from "../components/DiagramCanvas.vue";
import SourceEditor from "../components/SourceEditor.vue";
import { defaultEditorConfig, defaultSharedSettings } from "../lib/defaults.js";
import { acquireLanguageServer, documentUri, type HylimoLanguageServer } from "../lib/language-server.js";
import { starters } from "../lib/source.js";
import { diagramConfig } from "../lib/theme.js";
import { embedInlineSize } from "@note/ui/lib/embed-scale";

/**
 * A HyLiMo diagram: the source and the picture, side by side, both live.
 *
 * This component owns the lifetimes and almost none of the behaviour. It opens the CRDT document,
 * takes a lease on the page's shared language server — which starts the two workers if this is the
 * first diagram anybody has opened — keeps the server's idea of the theme equal to the shell's, and
 * puts an editor and a canvas next to each other. The work is in the three modules underneath:
 * `lib/language-server.ts` relays, `lib/canvas.ts` puts sprotty in a shadow root, and
 * `lib/monarch.ts` colours the text.
 *
 * ### Why the editor exists even when it is not shown
 *
 * The language server's idea of an open document *is* the CodeMirror editor: `client.plugin(uri)` is
 * what sends `textDocument/didOpen`, what syncs every change, and what a `workspace/applyEdit` from
 * a graphical edit is applied through. An embedded diagram with no editor would be a picture of a
 * document the server had never been told about — so outside a tab the editor is mounted and
 * collapsed rather than absent, and where a toggle shows it, it opens a pane rather than starting an
 * editor. In an embed nothing shows it at all and the editor is mounted regardless: it is what makes
 * dragging a box work there, which is the right answer for a diagram on a page — what is on the page
 * is the diagram, not a screenshot of it.
 */

const props = withDefaults(
    defineProps<{
        ctx: ContainerContext;
        /**
         * Drawn for the render service rather than for a person (D13): no source pane, and the two
         * `data-export-*` attributes it waits on. Set by `DiagramExport.vue` and by nothing else.
         */
        forExport?: boolean;
    }>(),
    { forExport: false }
);

/**
 * Whether the diagram has been laid out, which for an export is the only interesting fact about it.
 *
 * `@natural` is the layout engine reporting the drawing's own extent, off the wire and on the same
 * message that carries the model — so it fires exactly once the picture exists and never before.
 * There is no other honest signal: a canvas that has been mounted is a box, and a box is what a
 * screenshot of a diagram that never rendered also looks like.
 */
const drawn = ref(false);
let settle: ReturnType<typeof setTimeout> | undefined;
const server = shallowRef<HylimoLanguageServer>();
const handle = shallowRef<DocumentHandle>();
const failure = ref<string>();
const empty = ref(false);
/**
 * Where the diagram is being shown, which is what decides whether there is a source pane at all.
 *
 * On a page there is not. An embed is a diagram somebody put in their prose to be *looked at*; the
 * program behind it is the business of the tab it lives in, so the card shows the picture and
 * nothing else — no drawer, and no button offering one.
 */
const isEmbed = props.ctx.mode === "embed";
const showSource = ref(props.ctx.mode === "full" && !props.forExport);

/**
 * Where the wheel has somewhere else to be, which is everywhere but a tab.
 *
 * A tab is a box of its own: nothing behind the canvas scrolls, so the wheel is the diagram's and
 * zooming on it is what everyone expects. A page and a sidebar listing are scrollers with a diagram
 * in them, and there the picture takes the gesture only once somebody has clicked it —
 * `DiagramCanvas.vue` is where that is done and why. An export has no pointer at all; the flag is
 * false there because the page it is drawn on scrolls, not because anything will ever ask.
 */
const wheelNeedsFocus = props.ctx.mode !== "full" && !props.forExport;
const editorRef = useTemplateRef<InstanceType<typeof SourceEditor>>("editor");
const splitter = useTemplateRef<HTMLDivElement>("splitter");

let release: (() => void) | undefined;
let editorView: EditorView | undefined;
const disposers: (() => void)[] = [];

const editable = computed(() => permissionAtLeast(props.ctx.permission.value, "edit"));

/**
 * This view's document URI, unique per **mounted view** rather than per container.
 *
 * A diagram can be in a tab and embedded in the page beside it at the same moment. One URI for both
 * would be one document on the server with two canvases claiming the same client id, and the second
 * open would be refused. Two URIs is two renders of the same text — a little more work for the
 * layouting server, and the only arrangement in which both pictures are actually live.
 */
const uri = documentUri(props.ctx.containerId);

/**
 * How much of the width the source gets, remembered by the *view* rather than by this component.
 *
 * Splitting a pane rebuilds every instance in it (ADR 0013), and a split you had dragged to a width
 * that suits your diagram should not come back at the default.
 */
const sourceShare = props.ctx.view.ref("sourceShare", 42);

/**
 * On a page, a diagram is as tall as the diagram.
 *
 * Everywhere else this view fills what it is given: a tab, a sidebar and the render service all hand
 * it a box. An embed does not — the card is a block in a paragraph flow and takes the height of what
 * is in it — so `h-full` there resolves against nothing, the card collapses to its caption, and a
 * canvas with no height fits the picture into no pixels. The result is a diagram that is *drawn* and
 * invisible, which is worse than one that fails.
 *
 * So the picture supplies the missing dimension, as an **aspect ratio** rather than a height:
 * the card's width is the page's business (`contain: inline-size` on the embed), and a ratio is the
 * one thing the diagram can say about its size that stays true at whatever width it is given. It is
 * clamped at both ends because a ratio is not a promise about scale — a single class is a wide flat
 * box, a long sequence diagram is a tall thin one, and neither should decide the height of the page
 * it was quoted on.
 *
 * 16:9 until the layout engine has said otherwise: a box to draw the first render into.
 */
const natural = ref({ width: 16, height: 9 });
const embedBox = computed(() =>
    // An empty diagram has no size of its own yet, and what is drawn instead is the card offering a
    // shape to start from — taller than a 16:9 placeholder is at a phone's width, so it spilled over
    // the embed's caption. It gets the room it needs until there is a diagram to measure.
    isEmbed && starting.value
        ? { minHeight: "20rem" }
        : isEmbed || props.forExport
          ? props.forExport
              ? {
                    aspectRatio: `${natural.value.width} / ${natural.value.height}`,
                    minHeight: "9rem",
                    maxHeight: "60rem"
                }
              : {
                    // On a page, a share of the column rather than the diagram's own pixels
                    // (`embed-scale.ts`), and the picture fitted to it (`DiagramCanvas`'s
                    // `naturalScale`): the same diagram is the same part of the page on any screen.
                    aspectRatio: `${natural.value.width + 2 * 16} / ${natural.value.height + 2 * 16}`,
                    inlineSize: embedInlineSize(natural.value.width + 2 * 16, natural.value.height + 2 * 16),
                    marginInline: "auto"
                }
          : undefined
);

/**
 * The layout engine has reported an extent, and stopped changing its mind.
 *
 * **The box has to come first, and on the export page there was none.** A tab, a sidebar and an embed
 * all hand this view a height; `.note-export-page` is a block in a document flow and hands it a page
 * width and nothing else, so `h-full` resolved against nothing, the canvas was zero pixels tall, and
 * sprotty's fit divided by it — every diagram exported as a drawing whose root carried
 * `transform="scale(0.01) translate(100000,NaN)"`, which draws nothing at all. So an export is sized
 * the way an embed is, by the diagram's own aspect ratio, for exactly the reason the embed is.
 *
 * That makes readiness two-stage rather than one, and the debounce is not a guess at a duration: the
 * first render is fitted into the 16:9 placeholder, reports its real extent, changes the box, and is
 * re-fitted. Reporting ready on the first extent would photograph the diagram mid-fit. A quiet
 * `natural` is the engine saying the second fit is the last one.
 */
function settled(): void {
    clearTimeout(settle);
    settle = setTimeout(() => (drawn.value = true), 150);
}

onMounted(() => void open());

async function open(): Promise<void> {
    try {
        const lease = acquireLanguageServer();
        release = () => lease.release();
        server.value = lease.server;
        /**
         * A worker that never answers is a blank canvas with nothing said about it — and the reasons
         * it happens are all environmental (a chunk the asset proxy would not serve, a policy that
         * refused the worker), so the message is worth showing rather than logging.
         */
        void lease.server.ready.catch((error: unknown) => {
            failure.value = `The diagram language server did not start: ${
                error instanceof Error ? error.message : String(error)
            }`;
        });
        const opened = await props.ctx.document(props.ctx.containerId);
        await opened.ready;
        handle.value = opened;
        configure(lease.server);
        listen(lease.server);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
        props.ctx.log.error("could not open the diagram", { error: String(error) });
    }
}

/**
 * The server's configuration: the theme, plus this person's editor settings.
 *
 * Pushed on every change rather than once, because the theme is a runtime property of the shell —
 * the pane can go from light to dark without this component being rebuilt, and a diagram that kept
 * its old colours would be the only black-on-white rectangle on a dark screen. It is a *shared*
 * server, so the last diagram to speak sets the colours for all of them; that is correct, because
 * every one of them is in the same page and the same theme.
 */
function configure(current: HylimoLanguageServer): void {
    const push = (): void => {
        current.configure({
            diagramConfig: diagramConfig(props.ctx.root, props.ctx.platform.theme.value),
            settings: defaultSharedSettings,
            editorConfig: editorConfig()
        });
    };
    push();
    disposers.push(watch(() => props.ctx.platform.theme.value, push));
    disposers.push(watch(() => props.ctx.settings.userValues.value, push, { deep: true }));
}

function editorConfig(): EditorConfig {
    if (props.forExport) {
        // None of the three is part of the diagram. The grid is the clearest: it is drawn *into the
        // SVG*, so an exported drawing carried a field of editing dots behind the picture — visible in
        // the file somebody attaches to a mail, and in the PDF. The toolbox and snapping are editing
        // affordances for the same reason an export has no source pane.
        return { toolboxEnabled: false, snappingEnabled: false, gridEnabled: false };
    }
    const stored = props.ctx.settings.userValues.value;
    return {
        toolboxEnabled: (stored.toolboxEnabled as boolean | undefined) ?? defaultEditorConfig.toolboxEnabled,
        snappingEnabled: (stored.snappingEnabled as boolean | undefined) ?? defaultEditorConfig.snappingEnabled,
        gridEnabled: (stored.gridEnabled as boolean | undefined) ?? defaultEditorConfig.gridEnabled
    };
}

function listen(current: HylimoLanguageServer): void {
    /**
     * The toolbox's own buttons write back through the language server, which is the only thing that
     * knows they were pressed: sprotty sends it an `updateEditorConfig` action and it tells every
     * client. Storing that is what makes a toolbox somebody closed stay closed in the next diagram.
     */
    disposers.push(
        current.on(UpdateEditorConfigNotification.type, (config) => {
            void props.ctx.settings
                .setUser({ ...props.ctx.settings.userValues.value, ...config })
                .catch((error: unknown) => {
                    // Not worth a message in the pane: the toolbox is open or closed either way, and
                    // the only thing lost is that it will not be next time.
                    props.ctx.log.warn("could not store the diagram editor settings", { error: String(error) });
                });
        })
    );

    /**
     * "Show me where this element is written" — a navigation from the picture into the text, which
     * the server answers with a range. It opens the source pane if it was closed, because a reveal
     * that scrolled a hidden editor would be a click that did nothing — and it is declined outright
     * in an embed, where there is no pane to scroll and the request is to see code on somebody's
     * page.
     */
    disposers.push(
        current.on(PublishDocumentRevealNotification.type, (message) => {
            if (message.uri !== uri || editorView === undefined || isEmbed) {
                return;
            }
            revealSource();
            const view = editorView;
            const doc = view.state.doc;
            const at = (line: number, character: number): number => {
                const found = doc.line(Math.min(Math.max(line + 1, 1), doc.lines));
                return Math.min(found.from + character, found.to);
            };
            view.dispatch({
                selection: {
                    anchor: at(message.range.start.line, message.range.start.character),
                    head: at(message.range.end.line, message.range.end.character)
                },
                scrollIntoView: true
            });
            view.focus();
        })
    );
}

/**
 * Opens the source pane — everywhere it exists.
 *
 * Three things ask for it: a reveal from the picture, an undo over the picture, and picking a
 * starter. All three happen in an embed too, and there the pane has no toggle to close it again, so
 * a diagram somebody clicked would keep half a page of code they never asked to see.
 */
function revealSource(): void {
    if (isEmbed) {
        return;
    }
    showSource.value = true;
}

function onEditorReady(view: EditorView): void {
    editorView = view;
}

/** Puts one of the starters in the document, as an ordinary edit anybody could have typed. */
function start(source: string): void {
    const view = editorView;
    if (view === undefined) {
        return;
    }
    revealSource();
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: source } });
    view.focus();
}

/**
 * The divider between the source and the picture.
 *
 * `.note-resizer` from `@note/ui/base.css` and nothing of its own: one class is the whole appearance,
 * including the hit area that reaches four pixels either side, the brand-coloured line under the
 * pointer, and the `prefers-reduced-motion` answer. It is the same divider as the shell's panes, the
 * chat's room list and the table's column edges — a plugin that drew its own would be the one line in
 * the product that behaves differently.
 *
 * What is *not* reka's `SplitterGroup`: a `SplitterPanel` reports its size and order to the group
 * once, when it mounts, and the group keeps that snapshot — which is why the shell's own pane tree
 * stopped using it (`client/src/components/layout/LayoutNode.vue`). A source pane that can be
 * collapsed and reopened is the same problem in miniature: hiding the panel would leave the group
 * still holding its share, so the picture would keep a strip of empty pane beside it.
 */
const dragging = ref(false);
/** How much one press of an arrow key moves the divider, in percent of the pane. */
const STEP = 2;

/**
 * Below this width the source sits above the picture instead of beside it.
 *
 * Side by side on a phone gave each half under 200px: the source wrapped every line and the picture
 * was drawn at a size nobody could read. One above the other keeps the full width for both, and the
 * same share and the same divider — dragged up and down instead — decide how the height is split.
 */
const STACK_BELOW = 640;
const group = useTemplateRef<HTMLDivElement>("group");
const groupWidth = ref(Number.POSITIVE_INFINITY);
const stacked = computed(() => !isEmbed && groupWidth.value < STACK_BELOW);
const measureGroup = new ResizeObserver((entries) => {
    groupWidth.value = entries[0]?.contentRect.width ?? groupWidth.value;
});
watch(group, (element, previous) => {
    if (previous) {
        measureGroup.unobserve(previous);
    }
    if (element) {
        measureGroup.observe(element);
    }
});
onBeforeUnmount(() => measureGroup.disconnect());
watch(stacked, () => void Promise.resolve().then(() => editorRef.value?.remeasure()));

function clampShare(share: number): number {
    return Math.min(Math.max(share, 12), 88);
}

function onSplitterDown(event: PointerEvent): void {
    const bar = splitter.value;
    const group = bar?.parentElement;
    if (bar === undefined || bar === null || group === null || group === undefined) {
        return;
    }
    bar.setPointerCapture(event.pointerId);
    dragging.value = true;
    const box = group.getBoundingClientRect();
    const move = (moved: PointerEvent): void => {
        sourceShare.value = clampShare(
            stacked.value
                ? ((moved.clientY - box.top) / box.height) * 100
                : ((moved.clientX - box.left) / box.width) * 100
        );
    };
    const stop = (): void => {
        dragging.value = false;
        bar.removeEventListener("pointermove", move);
        bar.removeEventListener("pointerup", stop);
        bar.removeEventListener("pointercancel", stop);
        editorRef.value?.remeasure();
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerup", stop);
    bar.addEventListener("pointercancel", stop);
    event.preventDefault();
}

/** The keyboard half of the same control: a separator nobody can reach with a key is not a control. */
function nudge(by: number): void {
    sourceShare.value = clampShare(sourceShare.value + by);
    void Promise.resolve().then(() => editorRef.value?.remeasure());
}

watch(showSource, (shown) => {
    if (shown) {
        // The pane had no box while it was collapsed, so CodeMirror measured nothing of it. See
        // `SourceEditor.vue`.
        void Promise.resolve().then(() => editorRef.value?.remeasure());
    }
});

onBeforeUnmount(() => {
    for (const dispose of disposers.splice(0)) {
        dispose();
    }
    clearTimeout(settle);
    release?.();
    release = undefined;
});

/** Handed to the canvas so a Ctrl-Z over the picture reaches the one undo stack there is. */
const undo = (): boolean => editorRef.value?.undo() ?? false;
const redo = (): boolean => editorRef.value?.redo() ?? false;
const focusEditor = (): void => {
    revealSource();
    editorRef.value?.focus();
};

/** The empty state offers the shapes rather than a blank page. See `lib/source.ts`. */
const offers = computed(() => (empty.value && editable.value ? starters : []));

/**
 * While the shapes are on offer, the editor is not shown — and it is still mounted.
 *
 * An empty document has nothing to look at in either half, and an empty *code pane* beside a card
 * asking which diagram you want is two half-answers to the same question. It reads worst in the case
 * that produced it: select all, delete, and a diagram becomes a blank editor with a menu floating
 * over the blank canvas next to it. Hidden rather than unmounted, because this editor is what holds
 * the document open on the language server (see above) — and because clicking a shape has to put the
 * text somewhere.
 */
const starting = computed(() => offers.value.length > 0);

/**
 * Why this diagram will never be drawn, when that is already decided — the other half of the render
 * service's contract, and what keeps a hopeless export a sentence rather than a timeout.
 *
 * A diagram whose program draws nothing has nothing to export, and no amount of waiting changes that.
 * Reported only while exporting: on screen the same state is the card offering a shape to start from,
 * which is an invitation rather than a failure.
 */
const exportRefusal = computed(() =>
    props.forExport
        ? (failure.value ?? (empty.value ? "This diagram is empty, so there is nothing to export." : undefined))
        : undefined
);
</script>

<template>
    <!--
        `data-export-ready` and `data-export-error` are the render service's contract (`ExportView.vue`),
        and this view had neither — which meant every diagram export, in every format, waited out its
        twenty-second timeout and failed with "never reported itself ready". A diagram that is being
        exported is drawn by the same component as one being read, because laying it out is the
        language server's job and a second projection would be a second engine; what an export needs on
        top of that is only the signal, and the source pane out of the way.
    -->
    <div
        :class="isEmbed ? 'hylimo-embedded flex flex-col' : 'flex h-full min-h-0 flex-col'"
        data-testid="hylimo-view"
        :data-export-ready="forExport ? String(drawn) : undefined"
        :data-export-error="exportRefusal"
    >
        <p v-if="failure" class="p-6 text-[0.9rem] text-muted-foreground">{{ failure }}</p>
        <div
            v-else-if="handle && server"
            ref="group"
            class="flex min-h-0 flex-1"
            :class="stacked && 'flex-col'"
            :style="embedBox"
        >
            <!--
                Mounted always, shown when there is a reason to: the editor is what holds the document
                open on the language server, so a collapsed pane is a collapsed pane and not an absent
                editor. `v-show` rather than `v-if` for exactly that reason.
            -->
            <div
                v-show="showSource && !starting"
                class="min-h-0 min-w-0"
                :style="{ flex: `0 0 ${sourceShare}%` }"
                data-testid="hylimo-source-pane"
            >
                <SourceEditor
                    ref="editor"
                    :server="server"
                    :handle="handle"
                    :uri="uri"
                    :editable="editable"
                    @ready="onEditorReady"
                    @empty="empty = $event"
                />
            </div>
            <div
                v-show="showSource && !starting"
                ref="splitter"
                class="note-resizer"
                :class="stacked && 'note-resizer--horizontal'"
                :data-dragging="dragging || undefined"
                role="separator"
                :aria-orientation="stacked ? 'horizontal' : 'vertical'"
                :aria-valuenow="Math.round(sourceShare)"
                aria-label="Resize the source pane"
                tabindex="0"
                @pointerdown="onSplitterDown"
                @keydown.left.prevent="nudge(-STEP)"
                @keydown.right.prevent="nudge(STEP)"
                @keydown.up.prevent="nudge(-STEP)"
                @keydown.down.prevent="nudge(STEP)"
            />

            <div class="relative min-h-0 min-w-0 flex-1">
                <!--
                    Hidden while the document is empty, because the picture outlives the program.

                    A source that draws nothing is an *error* to the language server — "no diagram
                    returned" — not an empty diagram, so sprotty is never handed a new model and goes
                    on showing the last one it was given. Select all, delete, and the class you just
                    removed is still on the canvas behind the card offering to start a new diagram.
                    `v-show`, so the canvas keeps its box, its observers and its place on the server.
                -->
                <DiagramCanvas
                    v-show="!empty"
                    :server="server"
                    :root="ctx.root"
                    :uri="uri"
                    :editable="editable"
                    :wheel-needs-focus="wheelNeedsFocus"
                    :undo="undo"
                    :redo="redo"
                    :focus-editor="focusEditor"
                    :natural-scale="isEmbed"
                    @natural="
                        natural = $event;
                        settled();
                    "
                />

                <!--
                    An empty diagram is a legal program that draws nothing, so the pane would be blank
                    with no error and no hint. The offers put real SyncScript in the document — an
                    ordinary edit, undoable, and the same one a person could have typed.
                -->
                <div v-if="starting" class="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
                    <div
                        class="pointer-events-auto max-w-md rounded-lg border bg-card p-4 text-card-foreground select-none"
                    >
                        <p class="text-sm font-medium">Start this diagram</p>
                        <p class="mt-1 text-[0.8rem] text-muted-foreground">
                            A diagram is a program. Pick a shape to start from — or start empty, and write your own.
                        </p>
                        <div class="mt-3 flex flex-wrap gap-2">
                            <Button
                                v-for="starter in offers"
                                :key="starter.id"
                                variant="outline"
                                size="sm"
                                @click="start(starter.source)"
                            >
                                {{ starter.label }}
                            </Button>
                        </div>
                    </div>
                </div>

                <!--
                    Outside a tab the source is a drawer rather than a pane; this opens it. Not on a
                    page: an embed is the picture, and the code is a tab away for anybody who wants
                    it.
                -->
                <Button
                    v-if="ctx.mode !== 'full' && !isEmbed && !starting"
                    variant="ghost"
                    size="sm"
                    class="absolute right-2 bottom-2"
                    data-testid="hylimo-source-toggle"
                    @click="showSource = !showSource"
                >
                    {{ showSource ? "Hide source" : "Source" }}
                </Button>
            </div>
        </div>
        <div
            v-else
            class="flex items-center justify-center p-6 text-[0.9rem] text-muted-foreground"
            :class="isEmbed ? 'min-h-36' : 'h-full'"
        >
            Opening the diagram…
        </div>
    </div>
</template>
