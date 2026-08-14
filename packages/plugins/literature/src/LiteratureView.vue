<script setup lang="ts">
import ImportBox from "./ImportBox.vue";
import { carriesFiles, uploadInto } from "./files";
import {
    entryTypes,
    formatCitation,
    knownFields,
    readSource,
    sourceConfig,
    sourceUrl,
    toBibtex,
    type SourceFields
} from "./model";
import { parseBibtex } from "./bibtex";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, ref, shallowRef, watch } from "vue";

/**
 * A source, as a tab (§7.10).
 *
 * **The import box leads, and the form follows.** Filling twelve fields by hand is not how a
 * bibliography is made — pasting a DOI is (JabRef's "new entry from ID", which is what §7.10's
 * comparison is really about). So a source that is still empty shows the box and nothing else that
 * matters; one that has been filled keeps it behind a line of text, because by then it is the
 * exception rather than the way in.
 *
 * **The BibTeX box stays**, and is an editor rather than a display: everything typed above appears
 * in it and anything pasted into it fills the fields, because there is one model underneath
 * (`model.ts`) and neither view is the truth.
 *
 * **Files land here.** Dropping PDFs anywhere on this view — or choosing them — attaches them as
 * `file` containers under the source, through the `file.create` capability. This plugin never sees
 * the bytes.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const canEdit = computed(() => props.ctx.permission.value !== "view");

const title = ref(props.ctx.container.value.title);
const source = ref<SourceFields>(readSource(props.ctx.container.value.config, props.ctx.container.value.title));
const files = shallowRef<Container[]>([]);

const citation = computed(() => formatCitation(source.value, title.value));
const url = computed(() => sourceUrl(source.value));

/**
 * Whether this source is still a blank one. Not "has no title": a container created from the New…
 * menu is called "Untitled source" and has nothing else, which is exactly the state the import box
 * exists for.
 */
const isEmpty = computed(() => Object.keys(source.value.fields).filter((name) => name !== "title").length === 0);
const showImport = ref(false);

/** Fields the form has no box for — imported from BibTeX and kept rather than dropped. */
const otherFields = computed(() =>
    Object.keys(source.value.fields)
        .filter((name) => name !== "title" && !(knownFields as readonly string[]).includes(name))
        .sort()
);

let writing = false;
watch(
    () => props.ctx.container.value,
    (container) => {
        if (writing) {
            return;
        }
        title.value = container.title;
        source.value = readSource(container.config, container.title);
    },
    { deep: true }
);

// --- the files under it ---------------------------------------------------------------------------

async function loadFiles(): Promise<void> {
    try {
        const page = await props.ctx.containers.children(props.ctx.containerId, { limit: 50 });
        files.value = page.items.filter((child) => child.type === "file");
    } catch (error) {
        props.ctx.log.debug("could not list the source's files", { error: String(error) });
    }
}

void loadFiles();

const unsubscribe = props.ctx.containers.onChanged((event) => {
    if (event.parentId === props.ctx.containerId) {
        void loadFiles();
    }
});
props.ctx.onDispose(() => unsubscribe());

const dropping = ref(false);
const uploading = ref(false);

async function attach(list: FileList | null): Promise<void> {
    const chosen = [...(list ?? [])];
    if (chosen.length === 0 || !canEdit.value) {
        return;
    }
    uploading.value = true;
    try {
        const { added, failed, unsupported } = await uploadInto(props.ctx, chosen);
        if (unsupported) {
            props.ctx.ui.toast("Files cannot be stored here", {
                kind: "warning",
                description: "No installed plugin provides a file container type."
            });
            return;
        }
        if (added > 0) {
            props.ctx.ui.toast(`Attached ${added} ${added === 1 ? "file" : "files"}`, { kind: "success" });
            await loadFiles();
        }
        if (failed.length > 0) {
            props.ctx.ui.toast(`${failed.length} could not be attached`, {
                kind: "error",
                description: failed.join(", ")
            });
        }
    } finally {
        uploading.value = false;
    }
}

function onDragOver(event: DragEvent): void {
    if (!canEdit.value || !carriesFiles(event.dataTransfer)) {
        return;
    }
    // Both, and in this order: without `preventDefault` on dragover the drop never fires, and
    // without the effect the cursor says "no" over a surface that will accept it.
    event.preventDefault();
    event.dataTransfer!.dropEffect = "copy";
    dropping.value = true;
}

function onDrop(event: DragEvent): void {
    if (!canEdit.value || !carriesFiles(event.dataTransfer)) {
        return;
    }
    event.preventDefault();
    dropping.value = false;
    void attach(event.dataTransfer?.files ?? null);
}

// --- writing ---------------------------------------------------------------------------------------

let timer: ReturnType<typeof setTimeout> | undefined;

function schedule(): void {
    if (!canEdit.value) {
        return;
    }
    clearTimeout(timer);
    timer = setTimeout(() => void write(), 400);
}

async function write(): Promise<void> {
    writing = true;
    try {
        const trimmed = title.value.trim() || "Untitled source";
        source.value.fields.title = trimmed;
        await props.ctx.containers.update(props.ctx.containerId, {
            title: trimmed,
            config: sourceConfig(source.value)
        });
    } catch (error) {
        props.ctx.ui.toast("Could not save the source", { kind: "error", description: String(error) });
    } finally {
        setTimeout(() => (writing = false), 50);
    }
}

props.ctx.onDispose(() => {
    clearTimeout(timer);
    if (canEdit.value) {
        void write();
    }
});

function setField(name: string, value: string): void {
    if (value.trim()) {
        source.value.fields[name] = value;
    } else {
        delete source.value.fields[name];
    }
    schedule();
}

/** What the import box produced, applied to this container. */
async function onImported(imported: SourceFields, importedTitle: string): Promise<void> {
    source.value = imported;
    title.value = importedTitle || title.value;
    showImport.value = false;
    await write();
}

// --- BibTeX ------------------------------------------------------------------------------------------

const bibtex = ref("");
const editingBibtex = ref(false);

watch(
    [source, title],
    () => {
        if (!editingBibtex.value) {
            bibtex.value = toBibtex(source.value, title.value);
        }
    },
    { deep: true, immediate: true }
);

async function applyBibtex(): Promise<void> {
    const entries = parseBibtex(bibtex.value);
    if (entries.length === 0) {
        props.ctx.ui.toast("That is not a BibTeX entry", { kind: "warning" });
        return;
    }
    const [first] = entries;
    title.value = first.fields.title ?? title.value;
    source.value = { entryType: first.type, citationKey: first.key, fields: { ...first.fields, title: title.value } };
    editingBibtex.value = false;
    await write();
}

async function copyBibtex(): Promise<void> {
    try {
        await navigator.clipboard.writeText(toBibtex(source.value, title.value));
        props.ctx.ui.toast("BibTeX copied", { kind: "success" });
    } catch {
        // Clipboard permission is the browser's to refuse; the text is on screen and selectable.
        props.ctx.ui.toast("The clipboard is not available — select the text instead", { kind: "warning" });
    }
}
</script>

<template>
    <div
        class="literature"
        :class="{ 'is-dropping': dropping }"
        @dragover="onDragOver"
        @dragleave="dropping = false"
        @drop="onDrop"
    >
        <input
            v-model="title"
            class="literature-title"
            type="text"
            :readonly="!canEdit"
            aria-label="Title"
            placeholder="Untitled source"
            @input="schedule"
        />

        <!-- Empty: the way in. Filled: one line, out of the way of the thing you came to read. -->
        <ImportBox v-if="canEdit && (isEmpty || showImport)" :ctx="ctx" :dense="!isEmpty" @applied="onImported" />
        <button v-else-if="canEdit" class="literature-quiet" type="button" @click="showImport = true">
            Fill in from a DOI, arXiv id, ISBN or link…
        </button>

        <p v-if="!isEmpty" class="literature-citation">{{ citation }}</p>
        <a v-if="url" class="literature-link" :href="url" target="_blank" rel="noreferrer noopener">{{ url }}</a>

        <section class="literature-files">
            <h2 class="literature-heading">Files</h2>
            <ul v-if="files.length > 0">
                <li v-for="file in files" :key="file.id">
                    <button class="literature-file" type="button" @click="ctx.ui.open(file.id)">
                        {{ file.title }}
                    </button>
                </li>
            </ul>
            <p v-if="canEdit" class="literature-drop">
                <label class="literature-button">
                    {{ uploading ? "Uploading…" : "Add files" }}
                    <input type="file" multiple hidden @change="attach(($event.target as HTMLInputElement).files)" />
                </label>
                <span class="literature-hint">or drop them anywhere on this page</span>
            </p>
            <p v-else-if="files.length === 0" class="literature-hint">No files.</p>
        </section>

        <details class="literature-details" :open="!isEmpty">
            <summary class="literature-heading">Fields</summary>
            <div class="literature-fields">
                <label class="literature-label">
                    Type
                    <select v-model="source.entryType" :disabled="!canEdit" @change="schedule">
                        <option v-for="type in entryTypes" :key="type" :value="type">{{ type }}</option>
                    </select>
                </label>
                <label class="literature-label">
                    Citation key
                    <input v-model="source.citationKey" type="text" :readonly="!canEdit" @input="schedule" />
                </label>

                <label v-for="name in knownFields" :key="name" class="literature-label">
                    {{ name }}
                    <textarea
                        v-if="name === 'abstract'"
                        :value="source.fields[name] ?? ''"
                        rows="4"
                        :readonly="!canEdit"
                        @input="setField(name, ($event.target as HTMLTextAreaElement).value)"
                    ></textarea>
                    <input
                        v-else
                        :value="source.fields[name] ?? ''"
                        type="text"
                        :readonly="!canEdit"
                        @input="setField(name, ($event.target as HTMLInputElement).value)"
                    />
                </label>

                <label v-for="name in otherFields" :key="name" class="literature-label">
                    {{ name }}
                    <input
                        :value="source.fields[name] ?? ''"
                        type="text"
                        :readonly="!canEdit"
                        @input="setField(name, ($event.target as HTMLInputElement).value)"
                    />
                </label>
            </div>
        </details>

        <details class="literature-details">
            <summary class="literature-heading">BibTeX</summary>
            <textarea
                v-model="bibtex"
                rows="10"
                spellcheck="false"
                :readonly="!canEdit"
                aria-label="BibTeX"
                @focus="editingBibtex = true"
            ></textarea>
            <div class="literature-actions">
                <button v-if="canEdit" class="literature-button" type="button" @click="applyBibtex">Apply</button>
                <button class="literature-button" type="button" @click="copyBibtex">Copy</button>
            </div>
        </details>
    </div>
</template>
