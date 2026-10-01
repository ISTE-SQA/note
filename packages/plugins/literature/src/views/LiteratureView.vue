<script setup lang="ts">
import ImportBox from "../components/ImportBox.vue";
import { ScrollArea } from "@note/ui/scroll-area";
import { carriesFiles, uploadInto } from "../lib/files";
import {
    entryTypes,
    formatCitation,
    knownFields,
    mergeSource,
    readSource,
    sourceConfig,
    sourceUrl,
    toBibtex,
    type SourceFields
} from "../lib/model";
import { parseBibtex } from "../lib/bibtex";
import { Button } from "@note/ui/button";
import { Field, FieldLabel } from "@note/ui/field";
import { Input } from "@note/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import { Textarea } from "@note/ui/textarea";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { MarkdownView } from "@note/editor-document/render";
import { ProseField } from "@note/editor-document/prose";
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
/** Typed here and not yet written: newer than anything that can arrive, and about to be saved. */
let pending = false;
watch(
    () => props.ctx.container.value,
    (container) => {
        if (writing || pending) {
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
    // Drawn from containers, not from their text: a document settling is nothing to redraw (ADR 0135).
    if (event.change === "content") {
        return;
    }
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

/** Crossing onto a field inside the page is a `dragleave` too; only leaving the page ends the highlight. */
function onDragLeave(event: DragEvent): void {
    if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) {
        dropping.value = false;
    }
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
    pending = true;
    timer = setTimeout(() => void write(), 400);
}

async function write(): Promise<void> {
    writing = true;
    pending = false;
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

/**
 * What the import box produced, folded into this container (ADR 0073).
 *
 * **Merged, not applied.** What is here wins and what is missing is filled in — see `mergeSource`.
 * This used to be a replace with the comment carried across by hand, which meant a source somebody
 * had typed a page number, a note and a corrected author into came back as whatever the DOI holds.
 *
 * Where the two disagree the record keeps its value and the person is told, once, in the toast: they
 * are the only one who can decide whether their own typing or Crossref is right about this paper, and
 * they cannot decide it if nobody says the question was asked.
 */
async function onImported(imported: SourceFields, importedTitle: string): Promise<void> {
    const merged = mergeSource(source.value, title.value, imported, importedTitle);
    source.value = merged.source;
    title.value = merged.title;
    showImport.value = false;
    await write();

    if (merged.kept.length > 0) {
        props.ctx.ui.toast(
            merged.filled.length > 0
                ? `Filled in ${merged.filled.length} ${merged.filled.length === 1 ? "field" : "fields"}`
                : "Nothing was missing",
            {
                kind: "info",
                description:
                    `Kept what you had for ${merged.kept.map((entry) => entry.field).join(", ")} — ` +
                    `the lookup says ${merged.kept[0]!.field} is “${clip(merged.kept[0]!.theirs)}”.`
            }
        );
    }
}

/** A value in a sentence: long enough to recognise, short enough to read. */
function clip(value: string): string {
    return value.length > 60 ? `${value.slice(0, 59)}…` : value;
}

/** The comment page was made, or emptied and taken away: either way the source records where it is. */
function rememberComment(id: string | null): void {
    source.value.commentId = id;
    void write();
}

// --- BibTeX ------------------------------------------------------------------------------------------

/**
 * The record as a `.bib` entry — **shown as a code block, edited only when asked**.
 *
 * It used to be a permanent `<textarea>`, which said the wrong thing about what this box is for. A
 * BibTeX entry is a rendering of the fields above it: it is generated on every keystroke, it is what
 * you take away to put in a paper, and the overwhelmingly common thing to do with it is copy it. A
 * text box invites typing into, and a text box that rewrites itself under the caret whenever the form
 * above changes is a text box that will eat somebody's edit.
 *
 * So the default is the same fenced block the rest of the product renders, with the same copy button
 * (`@note/editor-document/render`) — and hand-editing is one press away, behind a button, where it
 * cannot be started by accident.
 */
const bibtex = ref("");
const draft = ref("");
const editingBibtex = ref(false);

watch(
    [source, title],
    () => {
        bibtex.value = toBibtex(source.value, title.value);
    },
    { deep: true, immediate: true }
);

/** The block, as markdown, so the renderer draws it exactly as a fenced block anywhere else. */
const bibtexBlock = computed(() => `\`\`\`bibtex\n${bibtex.value}\n\`\`\``);

function editBibtex(): void {
    draft.value = bibtex.value;
    editingBibtex.value = true;
}

async function applyBibtex(): Promise<void> {
    const entries = parseBibtex(draft.value);
    if (entries.length === 0) {
        props.ctx.ui.toast("That is not a BibTeX entry", { kind: "warning" });
        return;
    }
    const [first] = entries;
    title.value = first.fields.title ?? title.value;
    source.value = {
        entryType: first.type,
        citationKey: first.key,
        fields: { ...first.fields, title: title.value },
        // The comment is not a BibTeX field and is not in what was pasted; it stays where it was.
        commentId: source.value.commentId
    };
    editingBibtex.value = false;
    await write();
}
</script>

<template>
    <!--
        The drop target is the pane, and what scrolls is inside it.

        Those are two different elements now and were one before: a form long enough to scroll is a
        form whose bottom half you cannot drop a PDF onto if the target scrolls away with it, and the
        outline that says "let go here" has to be drawn around the pane rather than around the part
        of the form that happens to be in view. `scroll-area-fill` is what makes the empty space under
        the last field still part of the form.
    -->
    <div
        class="literature flex h-full min-h-0 flex-col bg-background text-foreground"
        :class="dropping && 'rounded-md outline-1 -outline-offset-1 outline-brand'"
        @dragover="onDragOver"
        @dragleave="onDragLeave"
        @drop="onDrop"
    >
        <ScrollArea class="scroll-area-fill min-h-0 flex-1">
            <div class="flex flex-1 flex-col gap-3 p-4">
                <input
                    v-model="title"
                    class="border-0 border-b border-b-transparent bg-transparent py-0.5 text-[1.25rem] font-semibold text-foreground focus:border-b-border focus:outline-none"
                    type="text"
                    :readonly="!canEdit"
                    aria-label="Title"
                    placeholder="Untitled source"
                    @input="schedule"
                />

                <!-- Empty: the way in. Filled: one line, out of the way of the thing you came to read. -->
                <ImportBox
                    v-if="canEdit && (isEmpty || showImport)"
                    :ctx="ctx"
                    :dense="!isEmpty"
                    :closable="!isEmpty"
                    @applied="onImported"
                    @close="showImport = false"
                />
                <button
                    v-else-if="canEdit"
                    class="cursor-pointer self-start border-0 bg-transparent p-0 text-[0.75rem] text-muted-foreground underline underline-offset-2 hover:text-foreground"
                    type="button"
                    @click="showImport = true"
                >
                    Fill in from a DOI, arXiv id, ISBN or link…
                </button>

                <p v-if="!isEmpty" class="text-[0.9375rem]/[1.5]">{{ citation }}</p>
                <a
                    v-if="url"
                    class="text-[0.8125rem] text-primary [overflow-wrap:anywhere]"
                    :href="url"
                    target="_blank"
                    rel="noreferrer noopener"
                    >{{ url }}</a
                >

                <section class="[&_ul]:m-0 [&_ul]:flex [&_ul]:list-none [&_ul]:flex-wrap [&_ul]:gap-1.5 [&_ul]:p-0">
                    <h2 class="mb-1.5 text-[0.8125rem] font-semibold text-muted-foreground select-none">Files</h2>
                    <ul v-if="files.length > 0">
                        <li v-for="file in files" :key="file.id">
                            <button
                                class="cursor-pointer rounded-full border border-border bg-background px-[0.6rem] py-1 text-[0.8125rem] hover:bg-accent hover:text-accent-foreground"
                                type="button"
                                @click="ctx.ui.open(file.id)"
                            >
                                {{ file.title }}
                            </button>
                        </li>
                    </ul>
                    <p v-if="canEdit" class="mt-1.5 flex items-center gap-2">
                        <Button as="label" variant="outline" size="sm" class="cursor-pointer">
                            {{ uploading ? "Uploading…" : "Add files" }}
                            <input
                                type="file"
                                multiple
                                hidden
                                @change="attach(($event.target as HTMLInputElement).files)"
                            />
                        </Button>
                        <span class="text-[0.75rem] text-muted-foreground select-none"
                            >or drop them anywhere on this page</span
                        >
                    </p>
                    <p v-else-if="files.length === 0" class="text-[0.75rem] text-muted-foreground select-none">
                        No files.
                    </p>
                </section>

                <details
                    class="max-w-[52rem] [&>summary]:mb-2 [&>summary]:cursor-pointer [&>summary::marker]:text-muted-foreground"
                    :open="!isEmpty"
                >
                    <summary class="mb-1.5 text-[0.8125rem] font-semibold text-muted-foreground">Fields</summary>
                    <div class="grid max-w-[52rem] grid-cols-[repeat(auto-fit,minmax(14rem,1fr))] gap-2.5">
                        <!--
                    Not a `<label>`: the control below is a button and a portalled listbox, not a
                    native `<select>`, so wrapping it would put a label around a trigger that already
                    labels itself. `SelectTrigger` carries the association instead.
                -->
                        <Field>
                            <FieldLabel id="literature-type-label">Type</FieldLabel>
                            <Select v-model="source.entryType" :disabled="!canEdit" @update:model-value="schedule">
                                <SelectTrigger class="w-full" aria-labelledby="literature-type-label">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem v-for="type in entryTypes" :key="type" :value="type">
                                        {{ type }}
                                    </SelectItem>
                                </SelectContent>
                            </Select>
                        </Field>
                        <Field>
                            <FieldLabel html-for="literature-citation-key">Citation key</FieldLabel>
                            <Input
                                id="literature-citation-key"
                                v-model="source.citationKey"
                                type="text"
                                :readonly="!canEdit"
                                @input="schedule"
                            />
                        </Field>

                        <!-- An abstract is a paragraph, not a field: it gets the width of the whole form. -->
                        <Field v-for="name in knownFields" :key="name" :class="name === 'abstract' && 'col-span-full'">
                            <FieldLabel :html-for="`literature-${name}`">{{ name }}</FieldLabel>
                            <Textarea
                                v-if="name === 'abstract'"
                                :id="`literature-${name}`"
                                class="resize-y"
                                :model-value="source.fields[name] ?? ''"
                                rows="4"
                                :readonly="!canEdit"
                                @input="setField(name, ($event.target as HTMLTextAreaElement).value)"
                            />
                            <Input
                                v-else
                                :id="`literature-${name}`"
                                :model-value="source.fields[name] ?? ''"
                                type="text"
                                :readonly="!canEdit"
                                @input="setField(name, ($event.target as HTMLInputElement).value)"
                            />
                        </Field>

                        <Field v-for="name in otherFields" :key="name">
                            <FieldLabel :html-for="`literature-${name}`">{{ name }}</FieldLabel>
                            <Input
                                :id="`literature-${name}`"
                                :model-value="source.fields[name] ?? ''"
                                type="text"
                                :readonly="!canEdit"
                                @input="setField(name, ($event.target as HTMLInputElement).value)"
                            />
                        </Field>
                    </div>
                </details>

                <!-- What you actually came here to write: the reading notes, the argument with the paper,
             the figure worth stealing. A page of its own (ADR 0021), so it can hold an embed. -->
                <section class="flex max-w-[52rem] flex-col">
                    <h2 class="mb-1.5 text-[0.8125rem] font-semibold text-muted-foreground select-none">Comment</h2>
                    <ProseField
                        :ctx="ctx"
                        title="Comment"
                        :known-id="source.commentId ?? undefined"
                        :editable="canEdit"
                        add-label="Write a comment"
                        @created="rememberComment"
                        @removed="rememberComment(null)"
                    />
                </section>

                <details
                    class="max-w-[52rem] [&>summary]:cursor-pointer [&>summary::marker]:text-muted-foreground [&_textarea]:w-full [&_textarea]:max-w-[52rem] [&_textarea]:font-mono [&_textarea]:text-xs"
                >
                    <summary class="mb-1.5 text-[0.8125rem] font-semibold text-muted-foreground">BibTeX</summary>
                    <!-- A rendering of the fields above, not a second place to keep them: copied far more
                 often than it is edited, so it is a code block first and a text box on request. -->
                    <template v-if="!editingBibtex">
                        <MarkdownView class="max-w-[52rem] text-[0.8125rem] [&_pre]:w-full" :source="bibtexBlock" />
                        <div v-if="canEdit" class="mt-1.5 flex gap-1.5">
                            <Button variant="outline" size="sm" type="button" @click="editBibtex">Edit</Button>
                        </div>
                    </template>
                    <template v-else>
                        <Textarea
                            v-model="draft"
                            class="resize-y font-mono"
                            rows="10"
                            spellcheck="false"
                            aria-label="BibTeX"
                        />
                        <div class="mt-1.5 flex gap-1.5">
                            <Button size="sm" type="button" @click="applyBibtex">Apply</Button>
                            <Button variant="outline" size="sm" type="button" @click="editingBibtex = false"
                                >Cancel</Button
                            >
                        </div>
                    </template>
                </details>
            </div>
        </ScrollArea>
    </div>
</template>
