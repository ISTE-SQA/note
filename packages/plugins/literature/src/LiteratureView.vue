<script setup lang="ts">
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
 * A source, as a tab (§7.10): the citation as it will read, the fields, the files, and the BibTeX.
 *
 * **The BibTeX box is an editor, not a display.** Pasting a publisher's entry into it and pressing
 * "Apply" fills in every field at once — which is how a source actually gets into a bibliography,
 * and it means the import path and the export path are the same box. Everything a person types in
 * the fields above appears in it, and everything they paste into it appears in the fields; there is
 * one model underneath (`model.ts`) and neither view is the truth.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const canEdit = computed(() => props.ctx.permission.value !== "view");

const title = ref(props.ctx.container.value.title);
const source = ref<SourceFields>(readSource(props.ctx.container.value.config, props.ctx.container.value.title));
const files = shallowRef<Container[]>([]);

const citation = computed(() => formatCitation(source.value, title.value));
const url = computed(() => sourceUrl(source.value));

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

/**
 * A paste, applied. The first entry fills this container; any further entries in the same paste are
 * a `.bib` file rather than a citation, and go to the capability that makes one container each.
 */
async function applyBibtex(): Promise<void> {
    const entries = parseBibtex(bibtex.value);
    if (entries.length === 0) {
        props.ctx.ui.toast("That is not a BibTeX entry", { kind: "warning" });
        return;
    }
    const [first, ...rest] = entries;
    title.value = first.fields.title ?? title.value;
    source.value = {
        entryType: first.type,
        citationKey: first.key,
        fields: { ...first.fields, title: title.value }
    };
    editingBibtex.value = false;
    await write();

    if (rest.length > 0) {
        const capability = await props.ctx.capabilities.get("literature.fromBibtex");
        const created = (await capability?.invoke({
            bibtex: bibtex.value,
            parentId: props.ctx.container.value.parentId,
            skipFirst: true
        })) as { ids?: string[] } | undefined;
        const count = created?.ids?.length ?? 0;
        if (count > 0) {
            props.ctx.ui.toast(`Added ${count} more ${count === 1 ? "source" : "sources"}`, { kind: "success" });
        }
    }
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
    <div class="literature">
        <input
            v-model="title"
            class="literature-title"
            type="text"
            :readonly="!canEdit"
            aria-label="Title"
            placeholder="Untitled source"
            @input="schedule"
        />

        <p class="literature-citation">{{ citation }}</p>
        <a v-if="url" class="literature-link" :href="url" target="_blank" rel="noreferrer noopener">{{ url }}</a>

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

        <section v-if="files.length > 0" class="literature-files">
            <h2 class="literature-heading">Files</h2>
            <ul>
                <li v-for="file in files" :key="file.id">
                    <button class="literature-file" type="button" @click="ctx.ui.open(file.id)">
                        {{ file.title }}
                    </button>
                </li>
            </ul>
        </section>

        <section class="literature-bibtex">
            <h2 class="literature-heading">BibTeX</h2>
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
        </section>
    </div>
</template>
