<script setup lang="ts">
import { documentText } from "./collab";
import { cardInRange, landAt, selectEmbed } from "./embed-select";
import { editorSetup } from "./setup";
import type { OutboundConfig } from "./outbound-facet";
import type { SlashCommand } from "./slash";
import type { EmbedRenderer } from "./widgets";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { revealIn } from "@note/ui/lib/reveal";
import type { PresenceHandle } from "@note/plugin-api";
import { loroCollab } from "./crdt";
import type { LoroDoc, LoroText } from "loro-crdt";
import { presenceCarets } from "./presence";
import { onBeforeUnmount, onMounted, shallowRef, watch } from "vue";

/**
 * The document editor (ADR 0001) — one CodeMirror view over markdown source, live-previewed.
 *
 * Two ways to use it, and both matter:
 *
 * - **collaborative**, given a `doc`: the CRDT's text container *is* the editor's document. No
 *   `modelValue`, no save, no debounce to a store — `crdt.ts` binds the two, and the shell's
 *   document layer ships the updates.
 * - **standalone**, given `modelValue`: an ordinary two-way-bound markdown field, which is what mail
 *   compose, chat compose and the agent's input need before there is a container to sync.
 */

const props = withDefaults(
    defineProps<{
        /** The container's CRDT document. Present means collaborative. */
        doc?: LoroDoc;
        /**
         * Presence for that document. Without it the editor works but shows no remote cursors.
         *
         * **Who each caret belongs to is not passed in.** The platform fills a peer's `userId` and
         * `displayName` from the session behind its socket, so the label and the colour come from
         * there — see `presence.ts` for the version of this that carried the name itself and got it
         * wrong between two machines.
         */
        presence?: PresenceHandle;
        /** Standalone content. Ignored when `doc` is set. */
        modelValue?: string;
        readonly?: boolean;
        placeholder?: string;
        embed?: EmbedRenderer;
        commands?: SlashCommand[];
        /**
         * This editor is a **composer** — what is written here leaves the product, and each embed in
         * it is exported on the way (§7.6). Set by the mail and chat composers; absent everywhere
         * else, which is what keeps "send this one as…" off the ⋯ menu of a page that is not going
         * anywhere.
         */
        outbound?: OutboundConfig;
        /** Host extensions — a drop handler, a keymap. Applied after everything this component adds. */
        extensions?: Extension[];
        /**
         * Which text inside `doc` this editor is over. The document's own `CONTENT` unless said
         * otherwise (ADR 0072).
         *
         * A `document@1` container has one text and this is it. A **table cell** is a `LoroText`
         * nested inside a grid, and binding the same editor to it is what makes a cell hold
         * everything a document can — the alternative being a second editor that would have to grow
         * live preview, slash commands and embeds all over again.
         */
        textOf?: (doc: LoroDoc) => LoroText;
    }>(),
    // Spelled out rather than left implicit: `vue/require-default-prop` is on, and "absent" is a
    // meaningful state for most of these — no `doc` means standalone, no `presence` means no cursors.
    {
        modelValue: "",
        readonly: false,
        doc: undefined,
        presence: undefined,
        placeholder: undefined,
        embed: undefined,
        commands: undefined,
        outbound: undefined,
        extensions: undefined,
        textOf: undefined
    }
);

/** The text this editor is bound to. `documentText` is the default and the overwhelming case. */
const textOf = (doc: LoroDoc): LoroText => (props.textOf ?? documentText)(doc);

const emit = defineEmits<{ "update:modelValue": [string] }>();

const host = shallowRef<HTMLDivElement>();
const view = shallowRef<EditorView>();

function collaborative(doc: LoroDoc): Extension[] {
    // Loro's undo manager, not CodeMirror's: it knows which operations were ours and leaves a
    // colleague's paragraph alone when we press Ctrl-Z. `crdt.ts` says why the binding is the
    // repository's own rather than `loro-codemirror`'s.
    const extensions: Extension[] = [loroCollab(doc, textOf)];

    if (props.presence) {
        // After `loroCollab`, deliberately: a caret is published as a Loro `Cursor`, and the cursor
        // for the position just typed at only exists once the character is in the document.
        extensions.push(presenceCarets(doc, textOf, props.presence));
    }
    return extensions;
}

function standalone(): Extension[] {
    return [
        EditorView.updateListener.of((update) => {
            if (update.docChanged) {
                emit("update:modelValue", update.state.doc.toString());
            }
        })
    ];
}

onMounted(() => {
    const doc = props.doc;
    view.value = new EditorView({
        parent: host.value,
        doc: doc ? textOf(doc).toString() : props.modelValue,
        extensions: editorSetup({
            readonly: props.readonly,
            ...(props.placeholder ? { placeholder: props.placeholder } : {}),
            ...(props.embed ? { embed: props.embed } : {}),
            ...(props.commands ? { commands: props.commands } : {}),
            ...(props.outbound ? { outbound: props.outbound } : {}),
            nativeHistory: !doc,
            extra: [...(doc ? collaborative(doc) : standalone()), ...(props.extensions ?? [])]
        })
    });
});

// Standalone only: a `doc`-backed editor is driven by the CRDT and must never be reset from a prop,
// which would fight the binding and lose keystrokes.
watch(
    () => props.modelValue,
    (value) => {
        const editor = view.value;
        if (!editor || props.doc || value === editor.state.doc.toString()) {
            return;
        }
        editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
    }
);

onBeforeUnmount(() => {
    view.value?.destroy();
    view.value = undefined;
});

/**
 * The element drawn for a position, for the settling scroll above.
 *
 * Asked of CodeMirror each time rather than captured, because it does not survive: the editor draws
 * only what is near the viewport and re-renders as heights change underneath, so the node holding a
 * line at one frame is routinely gone at the next. `domAtPos` throws outright for a position that is
 * not currently drawn, which is a normal state to be in for a frame or two and not an error.
 */
function lineAt(editor: EditorView, position: number): HTMLElement | undefined {
    try {
        const { node } = editor.domAtPos(position);
        const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement);
        return element?.closest<HTMLElement>(".cm-line") ?? element ?? undefined;
    } catch {
        return undefined;
    }
}

defineExpose({
    focus: () => view.value?.focus(),
    /**
     * Focuses the editor with the caret at the very end — or, when the last line is a card, with that
     * card selected, since there is no place after it on its own line to type (`landAt`).
     *
     * For a box that is *arrived at* rather than clicked into: a chat composer when its room opens, or
     * after a quote was put into it. Plain `focus()` keeps whatever selection the state holds, which
     * for an editor nobody has touched is position 0 — in front of a card, when the text starts with
     * one, where no caret can be.
     */
    toEnd: (): boolean => {
        const editor = view.value;
        if (!editor) {
            return false;
        }
        landAt(editor, editor.state.doc.length);
        return true;
    },
    /** The markdown source, for callers that need it without reading the CRDT. */
    source: () => view.value?.state.doc.toString() ?? "",
    /**
     * The CodeMirror view, for a host that hands it something the editor's own handlers did not see —
     * files dropped beside it (`takeFilesAtEnd`). `undefined` until the editor has mounted.
     */
    view: (): EditorView | undefined => view.value,
    /**
     * Where the line holding a source position starts, in client coordinates — for the page outline.
     *
     * From CodeMirror's height map rather than the DOM, because the line is usually not drawn: the
     * editor virtualises, and the headings of a long document are mostly off screen. A line that has
     * never been drawn is at its estimated height, which is close enough to say which section is being
     * read and is corrected the moment it is measured.
     */
    topAt: (position: number): number | undefined => {
        const editor = view.value;
        if (!editor) {
            return undefined;
        }
        const block = editor.lineBlockAt(Math.max(0, Math.min(position, editor.state.doc.length)));
        return editor.contentDOM.getBoundingClientRect().top + editor.documentPadding.top + block.top;
    },
    /**
     * Puts the selection on a range of the source and scrolls it into the middle of the viewport.
     *
     * For showing somebody a place they asked to be taken to — a search hit (ADR 0059). The caret
     * goes there too, because arriving somewhere you cannot immediately type is a worse arrival, and
     * `scrollIntoView` is CodeMirror's rather than the DOM's: the editor virtualises its viewport, so
     * a line four thousand characters down has no element to scroll to until it decides to draw one.
     *
     * Clamped, because the range comes from text that was read a moment ago and may have been edited
     * since — by this user in another pane, or by anyone else over the CRDT. A stale offset past the
     * end is a landing at the bottom of the document rather than a thrown error.
     */
    select: (from: number, to: number) => {
        const editor = view.value;
        if (!editor) {
            return false;
        }
        const end = editor.state.doc.length;
        const anchor = Math.max(0, Math.min(from, end));
        const head = Math.max(anchor, Math.min(to, end));
        /**
         * A range that **is** a card is the card, selected — see `cardInRange`. The scroll is asked
         * for separately because `selectEmbed` only brings the card into view, and arriving somewhere
         * means the middle of the pane rather than its bottom edge.
         */
        const card = cardInRange(editor.state, anchor, head);
        if (card) {
            selectEmbed(editor, card);
            editor.dispatch({ effects: EditorView.scrollIntoView(card.from, { y: "center" }) });
            void revealIn(editor.scrollDOM, () => lineAt(editor, card.from));
            return true;
        }
        editor.dispatch({
            selection: { anchor, head },
            scrollIntoView: true,
            effects: EditorView.scrollIntoView(anchor, { y: "center" })
        });
        editor.focus();
        /**
         * And then held there while the document finishes arriving.
         *
         * The dispatch above scrolls to where the match is *now*, which in a document with embedded
         * containers above it is not where the match ends up. An embed is a widget with a plugin
         * mounted inside it — a table, a drawing, a whole other document — and it occupies almost no
         * height until that mounts. Landing on a paragraph and then watching it slide off the bottom
         * as six embeds above it inflate is the reported behaviour, and it is worst exactly where
         * being taken somewhere matters most: a long document, a match near the end of it.
         *
         * `revealIn` re-centres on every frame in which the line moves and stops once it has held
         * still — so the wait is over whatever this document actually has to load, rather than a
         * guessed number of ticks. Not awaited: the selection is already correct and the caller's
         * answer does not depend on the settling.
         */
        void revealIn(editor.scrollDOM, () => lineAt(editor, anchor));
        return true;
    }
});
</script>

<template>
    <div ref="host" class="cm-note-host" data-slot="note-editor"></div>
</template>
