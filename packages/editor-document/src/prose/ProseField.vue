<script setup lang="ts">
import { createProse, dropEmptyProse, findProse } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { onBeforeUnmount, ref, shallowRef, useTemplateRef, watch } from "vue";

/**
 * The one field of a record that is prose, drawn as the document it is (ADR 0021).
 *
 * A calendar event's notes and a literature source's comment are the same thing in two plugins: a
 * page about the record, written by the person who keeps it, and the only part of either container
 * that wants headings, a task list and — the reason this exists at all — an **embed**. So both mount
 * the real document editor here, through `ui.embed(id, element, { mode: "full" })`: the shell mounts
 * the document plugin in its own shadow root, and what appears is not a lookalike of the editor but
 * the editor, with its slash commands, its drag-and-drop and its collaborative cursors.
 *
 * **Nothing exists until something is written.** A record with no prose has no child container and no
 * row in the tree; the button below creates one, and an empty one is taken away again when the view
 * closes. That is what keeps a calendar of two hundred appointments from being a calendar of two
 * hundred appointments and two hundred empty pages.
 */
const props = withDefaults(
    defineProps<{
        ctx: ContainerContext;
        /** What the document is called in the tree — "Notes", "Comment". */
        title: string;
        /** The id the record has recorded in its own config, if it has one. */
        knownId?: string;
        /** The plain-text field this replaces, carried into a document being created for the first time. */
        seed?: string;
        editable?: boolean;
        /** What the button says when there is nothing here yet. */
        addLabel?: string;
    }>(),
    { knownId: undefined, seed: undefined, editable: true, addLabel: undefined }
);

/**
 * `created` fires once, with the id the record must remember; `removed` when an empty one was taken
 * away again. The pointer lives on the record rather than being searched for among its children —
 * see {@link findProse} — so the record's own view is what writes it.
 */
const emit = defineEmits<{ created: [string]; removed: [] }>();

const host = useTemplateRef<HTMLElement>("host");
/** The page, once it exists. Named `prose` and not `document`: the global is needed in here. */
const prose = shallowRef<Container>();
const opening = ref(false);
const failure = ref("");

let dispose: (() => void) | undefined;

/** Mounts the document into our element, replacing whatever was there. */
async function mount(container: Container): Promise<void> {
    // Already showing this one. Not merely an optimisation: creating the page tells the record its
    // id, the record writes it to `config`, and the prop coming back down would otherwise mount the
    // same document a second time — tearing down the editor the caret had just been put in.
    if (dispose && prose.value?.id === container.id) {
        return;
    }
    prose.value = container;
    // After the `v-if` above it has actually put the element on the page: `ui.embed` refuses an
    // element that is not connected, because it cannot tell whether mounting there would recurse.
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const element = host.value;
    if (!element || prose.value?.id !== container.id) {
        return;
    }
    dispose?.();
    dispose = await props.ctx.ui.embed(container.id, element, { mode: "full", chrome: "none" });
}

async function load(): Promise<void> {
    const found = await findProse(props.ctx, {
        containerId: props.ctx.containerId,
        title: props.title,
        ...(props.knownId ? { knownId: props.knownId } : {})
    });
    if (found) {
        await mount(found);
    }
}

/**
 * Puts the caret in whatever the shell just mounted, whatever that turns out to be.
 *
 * The search descends through shadow roots because the editor is two of them down — the shell mounts
 * the document plugin in one, and the plugin mounts CodeMirror in another — and it asks the DOM
 * rather than the plugin, because a container is reached through an element and nothing else. What it
 * looks for is what a browser would focus: `contenteditable`, which is CodeMirror's content element,
 * or an ordinary field for whatever else a prose type might turn out to be.
 */
function focusInside(root: Element | ShadowRoot | null | undefined): boolean {
    if (!root) {
        return false;
    }
    const target = root.querySelector<HTMLElement>('[contenteditable="true"], textarea, input');
    if (target) {
        target.focus();
        return true;
    }
    for (const element of root.querySelectorAll("*")) {
        if (element.shadowRoot && focusInside(element.shadowRoot)) {
            return true;
        }
    }
    return false;
}

/**
 * The same, once the thing to focus exists.
 *
 * `ui.embed` resolves when the container's component is *mounted*, which is before it has opened its
 * CRDT document and built an editor — so a single attempt reliably finds nothing and the caret stays
 * on the button. Bounded, and it gives up quietly: a container type with nowhere to type is a
 * container type this cannot help with.
 */
function focusWhenReady(element: HTMLElement | null, attempts = 40): void {
    if (!element) {
        return;
    }
    if (focusInside(element.shadowRoot ?? element) || attempts <= 0) {
        return;
    }
    requestAnimationFrame(() => focusWhenReady(element, attempts - 1));
}

/** The button: the document is made here, and the record is told its id. */
async function add(): Promise<void> {
    if (opening.value || prose.value) {
        return;
    }
    opening.value = true;
    failure.value = "";
    try {
        const created = await createProse(props.ctx, {
            containerId: props.ctx.containerId,
            title: props.title,
            ...(props.seed ? { seed: props.seed } : {})
        });
        emit("created", created.id);
        await mount(created);
        // Pressing "Add notes" is somebody saying they want to write. A page that appears with the
        // caret still on the button they pressed makes them click a second time to start.
        focusWhenReady(host.value);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        opening.value = false;
    }
}

watch(
    () => props.knownId,
    () => void load(),
    { immediate: true }
);

/**
 * Closing the view: an untouched page goes.
 *
 * Whether it was made a moment ago or last week — a note somebody emptied is a note they no longer
 * want in their tree, and the container is soft-deleted like any other, so it is recoverable if that
 * reading was wrong. What is never removed is a page with containers under it: an embed inserted into
 * the notes lives there, and "no text" does not mean "nothing in it".
 */
onBeforeUnmount(() => {
    dispose?.();
    dispose = undefined;
    const container = prose.value;
    if (container && props.editable) {
        void dropEmptyProse(props.ctx, container).then((dropped) => {
            if (dropped) {
                emit("removed");
            }
        });
    }
});
</script>

<template>
    <div class="note-prose">
        <p v-if="failure" class="note-prose-error">{{ failure }}</p>
        <!-- The mount point is the shell's; nothing of ours goes inside it. -->
        <div v-show="prose" ref="host" class="note-prose-host note-focus-ring"></div>
        <button v-if="!prose && editable" class="note-prose-add" type="button" :disabled="opening" @click="add">
            {{ opening ? "Opening…" : (addLabel ?? `Add ${title.toLowerCase()}`) }}
        </button>
        <p v-else-if="!prose" class="note-prose-empty">Nothing written here.</p>
    </div>
</template>
