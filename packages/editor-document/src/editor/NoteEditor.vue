<script setup lang="ts">
import { CONTENT, bridgePresence, createEphemeralStore, documentText, peerColorClass } from "./collab";
import { editorSetup } from "./setup";
import type { SlashCommand } from "./slash";
import type { EmbedRenderer } from "./widgets";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { PresenceHandle } from "@note/plugin-api";
import { loroCollab } from "./crdt";
import type { LoroDoc } from "loro-crdt";
import { LoroEphemeralPlugin } from "loro-codemirror";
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
        /** Presence for that document. Without it the editor works but shows no remote cursors. */
        presence?: PresenceHandle;
        /** Who we are, for the cursor label other people see. */
        user?: { id: string; name: string };
        /** Standalone content. Ignored when `doc` is set. */
        modelValue?: string;
        readonly?: boolean;
        placeholder?: string;
        embed?: EmbedRenderer;
        commands?: SlashCommand[];
        /** Host extensions — a drop handler, a keymap. Applied after everything this component adds. */
        extensions?: Extension[];
    }>(),
    // Spelled out rather than left implicit: `vue/require-default-prop` is on, and "absent" is a
    // meaningful state for most of these — no `doc` means standalone, no `presence` means no cursors.
    {
        modelValue: "",
        readonly: false,
        doc: undefined,
        presence: undefined,
        user: undefined,
        placeholder: undefined,
        embed: undefined,
        commands: undefined,
        extensions: undefined
    }
);

const emit = defineEmits<{ "update:modelValue": [string] }>();

const host = shallowRef<HTMLDivElement>();
const view = shallowRef<EditorView>();
let disposePresence: (() => void) | undefined;

function collaborative(doc: LoroDoc): Extension[] {
    // Loro's undo manager, not CodeMirror's: it knows which operations were ours and leaves a
    // colleague's paragraph alone when we press Ctrl-Z. `crdt.ts` says why the binding is the
    // repository's own rather than `loro-codemirror`'s.
    const extensions: Extension[] = [loroCollab(doc, documentText)];

    if (props.presence && props.user) {
        const store = createEphemeralStore();
        disposePresence = bridgePresence(props.presence, store);
        extensions.push(
            ...LoroEphemeralPlugin(
                doc,
                store,
                { name: props.user.name, colorClassName: peerColorClass(props.user.id) },
                documentText
            )
        );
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
        doc: doc ? doc.getText(CONTENT).toString() : props.modelValue,
        extensions: editorSetup({
            readonly: props.readonly,
            ...(props.placeholder ? { placeholder: props.placeholder } : {}),
            ...(props.embed ? { embed: props.embed } : {}),
            ...(props.commands ? { commands: props.commands } : {}),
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
    disposePresence?.();
    view.value?.destroy();
    view.value = undefined;
});

defineExpose({
    focus: () => view.value?.focus(),
    /** The markdown source, for callers that need it without reading the CRDT. */
    source: () => view.value?.state.doc.toString() ?? "",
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
        editor.dispatch({
            selection: { anchor, head },
            scrollIntoView: true,
            effects: EditorView.scrollIntoView(anchor, { y: "center" })
        });
        editor.focus();
        return true;
    }
});
</script>

<template>
    <div ref="host" class="cm-note-host" data-slot="note-editor"></div>
</template>
