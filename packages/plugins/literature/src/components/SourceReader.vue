<script setup lang="ts">
import { authorNames, entryLabel, formatCitation, knownFields, toBibtex, type SourceFields } from "../lib/model";
import { linkify, sourceLinks } from "../lib/links";
import type { LibraryHost, TitleFit } from "../lib/host";
import { Button } from "@note/ui/button";
import { copyText } from "@note/ui/lib/clipboard";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { MarkdownView } from "@note/editor-document/render";
import { Copy, ExternalLink, FileDown, FileText, Pencil } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef } from "vue";

/**
 * A source, read (§7.10).
 *
 * **What a record is for, most of the time.** A citation's fields are typed once, on import, and then
 * looked up for years — so the page opens on the paper rather than on twelve input boxes: the title,
 * every author, where it appeared, and the places it can be followed to. The form is one press away
 * (`LiteratureView`), and nothing here can be changed by a stray click.
 *
 * **Every identifier is a door.** A DOI, an arXiv id, an ISBN and a PubMed id are each an address
 * with a resolver in front of it (`lib/links.ts`), and the form showed them as the characters
 * somebody typed. Here they are the places they lead.
 *
 * The slot is the part of the page that is the same in both modes — the files and the comment — and
 * sits between the paper and its fine print.
 */
const props = defineProps<{
    ctx: ContainerContext;
    source: SourceFields;
    title: string;
    files: Container[];
    /** The library this source is being read in, when it is — its byline then filters the shelf. */
    host?: LibraryHost;
    fetchingPdf?: boolean;
    /** False when a library draws the Edit button with its own (`lib/host.ts`). */
    ownControls?: boolean;
}>();

const emit = defineEmits<{ edit: []; fetchPdf: []; fit: [TitleFit] }>();

/**
 * The title's width on one line and its row's, for a library deciding whether its icons fit beside it
 * in a row. A hidden copy in the same type is the one-line width — the visible title is already
 * wrapped, by whatever the icons left it — and the row by the article it spans, whose width no inset
 * changes: measured from the row itself, a column's gutter would narrow the very thing it is decided by.
 */
const rowEl = useTemplateRef<HTMLElement>("articleEl");
const measureEl = useTemplateRef<HTMLElement>("measureEl");
let fitObserver: ResizeObserver | undefined;
onMounted(() => {
    if (!rowEl.value || !measureEl.value || typeof ResizeObserver === "undefined") {
        return;
    }
    const report = (): void =>
        emit("fit", {
            title: measureEl.value?.getBoundingClientRect().width ?? 0,
            row: rowEl.value?.getBoundingClientRect().width ?? 0
        });
    fitObserver = new ResizeObserver(report);
    fitObserver.observe(rowEl.value);
    fitObserver.observe(measureEl.value);
    report();
});
onBeforeUnmount(() => {
    fitObserver?.disconnect();
    emit("fit", { title: 0, row: 0 });
});

const canEdit = computed(() => props.ctx.permission.value !== "view");
const fields = computed(() => props.source.fields);

/** A long author list is the whole consortium; the first dozen say who wrote it. */
const AUTHORS_SHOWN = 12;
const allAuthors = ref(false);
const authors = computed(() => authorNames(fields.value.author ?? ""));
const shownAuthors = computed(() => (allAuthors.value ? authors.value : authors.value.slice(0, AUTHORS_SHOWN)));

/** "NeurIPS · vol. 12 (3) · pp. 770–778 · 2016" — where it appeared, then when. */
const venue = computed(
    () =>
        fields.value.journal ||
        fields.value.booktitle ||
        fields.value.publisher ||
        fields.value.school ||
        fields.value.institution ||
        ""
);
const issue = computed(() => {
    const { volume, number } = fields.value;
    if (volume && number) {
        return `vol. ${volume} (${number})`;
    }
    return volume ? `vol. ${volume}` : number ? `no. ${number}` : "";
});
const pages = computed(() => {
    const value = (fields.value.pages ?? "").replace(/\s*-{1,3}\s*/g, "–");
    return value ? (/[–,]/.test(value) ? `pp. ${value}` : `p. ${value}`) : "";
});
const kind = computed(() => entryLabel(props.source.entryType));

const links = computed(() => sourceLinks(props.source));

/** The attached copy, which is the one somebody wants rather than the publisher's. */
const pdf = computed(() =>
    props.files.find(
        (file) =>
            (file.config as { contentType?: string } | null)?.contentType === "application/pdf" ||
            /\.pdf$/i.test(file.title)
    )
);
/** What the service's `fetchPdf` reads to find one (`service/main.ts`). */
const canFetchPdf = computed(
    () => canEdit.value && !pdf.value && Boolean(fields.value.eprint || /^https?:\/\//i.test(fields.value.url ?? ""))
);

const keywords = computed(() =>
    (fields.value.keywords ?? "")
        .split(/\s*[,;]\s*/)
        .map((word) => word.trim())
        .filter(Boolean)
);

/**
 * Everything else the record holds, in the form's order and then alphabetically — the fine print,
 * folded away. Not the title, the authors, the abstract, the keywords or the note: those are the page.
 */
const drawnAbove = new Set(["title", "author", "abstract", "keywords", "note"]);
const details = computed(() => {
    const known = (knownFields as readonly string[]).filter((name) => fields.value[name] && !drawnAbove.has(name));
    const other = Object.keys(fields.value)
        .filter((name) => !drawnAbove.has(name) && !(knownFields as readonly string[]).includes(name))
        .sort();
    return [...known, ...other].map((name) => ({ name, parts: linkify(fields.value[name]!, name) }));
});

const bibtexBlock = computed(() => `\`\`\`bibtex\n${toBibtex(props.source, props.title)}\n\`\`\``);

async function copy(text: string, what: string): Promise<void> {
    if (await copyText(text)) {
        props.ctx.ui.toast(`${what} copied`, { kind: "success" });
    } else {
        props.ctx.ui.toast("The clipboard is not available", { kind: "warning" });
    }
}

const chip =
    "inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-[0.8125rem] text-foreground no-underline hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default disabled:opacity-60";
const sectionLabel = "mb-1.5 text-[0.8125rem] font-semibold text-muted-foreground select-none";
</script>

<template>
    <article ref="articleEl" class="flex flex-col gap-5" data-slot="source-reader">
        <!-- A column of a library's icons is a gutter beside the whole header, not only its first line. -->
        <header class="flex flex-col gap-2 pe-[var(--reader-gutter-end,0px)]">
            <!-- Inset at either end by whatever a library has floated over this row (`LibraryView`). -->
            <div
                class="relative flex items-start gap-3 ps-[var(--reader-inset-start,0px)] pe-[var(--reader-inset-end,0px)]"
                data-slot="source-title-row"
            >
                <!-- In a box of no size that clips it: a one-line copy must not widen the page. -->
                <span class="invisible absolute top-0 left-0 size-0 overflow-hidden" aria-hidden="true"
                    ><span
                        ref="measureEl"
                        class="inline-block text-[1.125rem]/[1.35] font-semibold whitespace-nowrap"
                        >{{ title || "Untitled source" }}</span
                    ></span
                >
                <!-- `pt-1`: 18px at 1.35 is a 24px line, centred on the 32px icon buttons at the row's top. -->
                <h1 class="m-0 min-w-0 flex-1 pt-1 text-[1.125rem]/[1.35] font-semibold text-balance">
                    {{ title || "Untitled source" }}
                </h1>
                <!-- An icon, like the open and close a library floats beside it: one row of controls. -->
                <Button
                    v-if="canEdit && ownControls !== false"
                    variant="ghost"
                    size="icon"
                    type="button"
                    class="size-8 flex-none text-muted-foreground"
                    aria-label="Edit"
                    data-tip="Edit this record"
                    data-testid="source-edit"
                    @click="emit('edit')"
                >
                    <Pencil class="size-4" aria-hidden="true" />
                </Button>
            </div>

            <!--
                In a library the byline is a filter: every name narrows the shelf to that person's
                papers. In a tab there is no shelf, and it is text.
            -->
            <p v-if="authors.length > 0" class="m-0 text-[0.9375rem]/[1.5]" data-slot="source-authors">
                <template v-for="(name, index) in shownAuthors" :key="index">
                    <button
                        v-if="host && name !== 'et al.'"
                        class="cursor-pointer border-0 bg-transparent p-0 text-start text-foreground underline decoration-border underline-offset-[3px] hover:decoration-foreground"
                        type="button"
                        :data-tip="`Show ${name}'s papers in this library`"
                        @click="host.showAuthor(name)"
                    >
                        {{ name }}</button
                    ><span v-else>{{ name }}</span
                    ><span v-if="index < shownAuthors.length - 1" class="text-muted-foreground">, </span>
                </template>
                <button
                    v-if="authors.length > AUTHORS_SHOWN"
                    class="ml-1 cursor-pointer border-0 bg-transparent p-0 text-muted-foreground underline underline-offset-2 hover:text-foreground"
                    type="button"
                    @click="allAuthors = !allAuthors"
                >
                    {{ allAuthors ? "fewer" : `and ${authors.length - AUTHORS_SHOWN} more` }}
                </button>
            </p>

            <p
                v-if="venue || issue || pages || fields.year || kind"
                class="m-0 flex flex-wrap items-baseline gap-x-2 text-[0.875rem] text-muted-foreground"
            >
                <span v-if="venue" class="text-foreground italic">{{ venue }}</span>
                <span v-if="issue">{{ issue }}</span>
                <span v-if="pages">{{ pages }}</span>
                <span v-if="fields.year" class="tabular-nums">{{ fields.year }}</span>
                <span
                    v-if="kind"
                    class="rounded-full border border-border px-2 py-[0.05rem] text-[0.75rem] not-italic select-none"
                    >{{ kind }}</span
                >
            </p>
        </header>

        <nav v-if="links.length > 0 || pdf || canFetchPdf" class="flex flex-wrap gap-1.5" aria-label="Open this paper">
            <button v-if="pdf" :class="chip" type="button" :data-tip="`Open ${pdf.title}`" @click="ctx.ui.open(pdf.id)">
                <FileText class="size-3.5 flex-none text-brand" aria-hidden="true" />
                <span class="font-semibold">PDF</span>
            </button>
            <a
                v-for="link in links"
                :key="link.kind"
                :class="chip"
                :href="link.href"
                target="_blank"
                rel="noreferrer noopener"
                :data-tip="link.href"
                :data-link="link.kind"
            >
                <span class="flex-none font-semibold">{{ link.label }}</span>
                <span
                    v-if="link.kind !== 'arxiv-pdf'"
                    class="min-w-0 truncate text-muted-foreground"
                    :class="link.kind !== 'url' && 'font-mono text-[0.75rem]'"
                    >{{ link.value }}</span
                >
                <ExternalLink class="size-3 flex-none text-muted-foreground" aria-hidden="true" />
            </a>
            <button
                v-if="canFetchPdf"
                :class="chip"
                type="button"
                :disabled="fetchingPdf"
                data-tip="Download the paper and attach it here"
                @click="emit('fetchPdf')"
            >
                <FileDown class="size-3.5 flex-none text-muted-foreground" aria-hidden="true" />
                <span>{{ fetchingPdf ? "Fetching the PDF…" : "Fetch the PDF" }}</span>
            </button>
        </nav>

        <div class="-mt-2 flex flex-wrap gap-1">
            <Button variant="ghost" size="sm" type="button" @click="copy(formatCitation(source, title), 'Citation')">
                <Copy class="size-3.5" aria-hidden="true" />
                Citation
            </Button>
            <Button
                v-if="source.citationKey"
                variant="ghost"
                size="sm"
                type="button"
                data-tip="Copy the key, for \cite{…}"
                @click="copy(source.citationKey, 'Citation key')"
            >
                <Copy class="size-3.5" aria-hidden="true" />
                <span class="font-mono text-[0.75rem]">{{ source.citationKey }}</span>
            </Button>
            <Button variant="ghost" size="sm" type="button" @click="copy(toBibtex(source, title), 'BibTeX')">
                <Copy class="size-3.5" aria-hidden="true" />
                BibTeX
            </Button>
        </div>

        <section v-if="fields.abstract">
            <h2 :class="sectionLabel">Abstract</h2>
            <p class="m-0 max-w-[72ch] text-[0.9375rem]/[1.65] text-pretty whitespace-pre-line">
                {{ fields.abstract }}
            </p>
        </section>

        <section v-if="keywords.length > 0">
            <h2 :class="sectionLabel">Keywords</h2>
            <ul class="m-0 flex list-none flex-wrap gap-1.5 p-0">
                <li
                    v-for="word in keywords"
                    :key="word"
                    class="rounded-full bg-accent px-2 py-0.5 text-[0.8125rem] text-accent-foreground"
                >
                    {{ word }}
                </li>
            </ul>
        </section>

        <section v-if="fields.note">
            <h2 :class="sectionLabel">Note</h2>
            <p class="m-0 max-w-[72ch] text-[0.9375rem]/[1.6] whitespace-pre-line [overflow-wrap:anywhere]">
                <template v-for="(part, index) in linkify(fields.note)" :key="index"
                    ><a
                        v-if="part.href"
                        class="text-primary"
                        :href="part.href"
                        target="_blank"
                        rel="noreferrer noopener"
                        >{{ part.text }}</a
                    ><template v-else>{{ part.text }}</template></template
                >
            </p>
        </section>

        <slot />

        <details class="[&>summary]:cursor-pointer [&>summary::marker]:text-muted-foreground">
            <summary :class="sectionLabel">Details</summary>
            <dl
                class="m-0 mt-1 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-5 gap-y-1 text-[0.875rem]"
                data-slot="source-details"
            >
                <dt class="text-muted-foreground">type</dt>
                <dd class="m-0">{{ source.entryType || "misc" }}</dd>
                <template v-if="source.citationKey">
                    <dt class="text-muted-foreground">citation key</dt>
                    <dd class="m-0 font-mono text-[0.8125rem]">{{ source.citationKey }}</dd>
                </template>
                <template v-for="row in details" :key="row.name">
                    <dt class="text-muted-foreground">{{ row.name }}</dt>
                    <dd class="m-0 [overflow-wrap:anywhere]">
                        <template v-for="(part, index) in row.parts" :key="index"
                            ><a
                                v-if="part.href"
                                class="text-primary"
                                :href="part.href"
                                target="_blank"
                                rel="noreferrer noopener"
                                >{{ part.text }}</a
                            ><template v-else>{{ part.text }}</template></template
                        >
                    </dd>
                </template>
            </dl>
        </details>

        <details class="[&>summary]:cursor-pointer [&>summary::marker]:text-muted-foreground">
            <summary :class="sectionLabel">BibTeX</summary>
            <MarkdownView class="mt-1 text-[0.8125rem] [&_pre]:w-full" :source="bibtexBlock" />
        </details>
    </article>
</template>
