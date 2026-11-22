<script setup lang="ts">
import { Glyph } from "@note/ui/glyph";
import { Button } from "@note/ui/button";
import { Textarea } from "@note/ui/textarea";
import { parseBibtex, type BibtexEntry } from "../lib/bibtex";
import { carriesFiles } from "../lib/files";
import { importBibtexFiles, isBibtexFile } from "../lib/import";
import { fromBibtex, type SourceFields } from "../lib/model";
import type { ContainerContext } from "@note/plugin-api";
import { cn } from "@note/ui/lib/utils";
import { computed, ref } from "vue";

/**
 * "Paste anything" — the box §7.10's JabRef comparison is really about.
 *
 * Filling twelve fields by hand is not how a bibliography gets made; pasting a DOI is. So this takes
 * a DOI, an arXiv id, an ISBN, a URL or a whole BibTeX entry, works out which it is, and fills the
 * source in front of you.
 *
 * **BibTeX never leaves the browser.** Somebody who pastes an entry has already done the lookup, and
 * a round trip to a service to be told what we can read here would be latency for nothing. Everything
 * else goes to this plugin's backend service through `ctx.rpc`, because `doi.org` is a foreign origin
 * and plugin code in the browser may not reach one (D4). The platform checks the caller's permission
 * on this container before the service hears about it (ADR 0010).
 *
 * A paste with **several** entries in it — a `.bib` file — fills this one and creates the rest beside
 * it through `literature.fromBibtex`, which is the same capability the agent will use.
 *
 * **Two hosts, one box.** A source shows it to fill *itself*; a library shows it to add a source it
 * does not have yet, and says so by naming where they go (`createIn`). Everything above that — what a
 * DOI is, how a paste with six entries in it behaves, when the PDF is fetched — is the same question
 * with the same answer, and a second box for the second host would be a second set of answers to keep
 * in step.
 */
const props = defineProps<{
    ctx: ContainerContext;
    dense?: boolean;
    /**
     * Merged over the box's own classes, `cn`-style, so a host can narrow it.
     *
     * The library's column wants a shorter box than a source page does, and that used to be a rule in
     * `style.css` reaching down from the parent — `.library-list > .import-box`. A parent reaching
     * into a child to change its size is a prop written the long way round, and it only worked because
     * unlayered CSS beats a Tailwind utility; `max-w-[44rem]` on the call site would have lost.
     */
    class?: string;
    /**
     * Where a looked-up entry becomes a container, for a host that is a **place** rather than a
     * record. Absent means this box fills the container it is drawn in, which is what a source does.
     */
    createIn?: string;
    /**
     * Whether the box can be put away — an X in its corner, and Escape. A host that shows the box
     * because there is nothing else to do yet (an empty source) leaves it off: closing the only way in
     * would leave a blank page.
     */
    closable?: boolean;
}>();
const emit = defineEmits<{
    applied: [source: SourceFields, title: string];
    created: [ids: string[]];
    close: [];
}>();

const query = ref("");
const state = ref<"idle" | "looking" | "failed">("idle");
const message = ref("");

/**
 * What a search by title found, when the box was given words rather than an identifier (ADR 0073).
 *
 * Candidates, not records: picking one runs the ordinary lookup on its identifier and lands the
 * publisher's own BibTeX, exactly as pasting that DOI would have.
 */
interface SourceHit {
    title: string;
    authors: string;
    year: string;
    venue: string;
    identifier: string;
    from: string;
}
const hits = ref<SourceHit[]>([]);
/** The PDF is fetched after the fields land, so it gets its own line rather than the Add button. */
const attaching = ref(false);
const busy = computed(() => state.value === "looking" || attaching.value);

interface LookupAnswer {
    ok?: boolean;
    bibtex?: string;
    from?: string;
    message?: string;
    /** Where the paper itself is, when the source said. See `LookupResult.pdfUrl` in the service. */
    pdfUrl?: string;
    pdfName?: string;
}

async function bibtexFor(input: string): Promise<LookupAnswer & { bibtex: string; from: string }> {
    if (/@[a-z]+\s*[{(]/i.test(input)) {
        return { bibtex: input, from: "bibtex" };
    }
    const answer = (await props.ctx.rpc({
        containerId: props.ctx.containerId,
        action: "lookup",
        payload: { query: input },
        permission: "edit"
    })) as LookupAnswer;

    if (!answer?.ok || !answer.bibtex) {
        throw new Error(answer?.message || "That could not be looked up.");
    }
    return { ...answer, bibtex: answer.bibtex, from: answer.from ?? "" };
}

/**
 * Fetches the paper, once the citation is in place.
 *
 * **After the fields, and never in front of them.** The lookup is what the user is waiting for, and a
 * thirty-megabyte download between pressing Add and seeing the title would make an import feel like a
 * failure. So this runs on its own, says what it is doing, and reports either way — a paywalled PDF
 * is an ordinary outcome and leaves a perfectly good citation behind.
 *
 * The service does the fetching, because `arxiv.org` is a foreign origin (D4).
 */
async function fetchPdf(answer: LookupAnswer, into: string): Promise<void> {
    if (!answer.pdfUrl) {
        return;
    }
    attaching.value = true;
    try {
        const result = (await props.ctx.rpc({
            containerId: into,
            action: "attachPdf",
            payload: { url: answer.pdfUrl, filename: answer.pdfName ?? "paper.pdf" },
            permission: "edit"
        })) as { ok?: boolean; attached?: boolean; message?: string };

        if (result?.ok && result.attached) {
            props.ctx.ui.toast(result.message ?? "The PDF is attached", { kind: "success" });
        } else if (!result?.ok) {
            props.ctx.ui.toast("The PDF could not be fetched", {
                kind: "warning",
                description: result?.message
            });
        }
    } catch (error) {
        props.ctx.ui.toast("The PDF could not be fetched", {
            kind: "warning",
            description: error instanceof Error ? error.message : undefined
        });
    } finally {
        attaching.value = false;
    }
}

/**
 * Words rather than an identifier: ask what papers are called that (ADR 0073).
 *
 * Tried **after** the lookup has refused, not instead of it, and that order is the whole design: a
 * DOI is an answer and a title is a question, so anything that can be resolved is resolved, and only
 * what cannot becomes a list to choose from. It also means no second control — one box, and what you
 * put in it decides what happens.
 */
async function searchFor(input: string): Promise<boolean> {
    const answer = (await props.ctx.rpc({
        containerId: props.ctx.containerId,
        action: "searchSources",
        payload: { query: input },
        permission: "edit"
    })) as { ok?: boolean; hits?: SourceHit[]; message?: string };

    hits.value = answer?.hits ?? [];
    return hits.value.length > 0;
}

/** A row was chosen: look it up properly, and take the same path a pasted DOI takes. */
async function pick(hit: SourceHit): Promise<void> {
    hits.value = [];
    query.value = hit.identifier;
    await run();
}

/**
 * Stores every entry of `bibtex` as a source under `parentId`, emits `created` and toasts; returns the
 * first new source's id, which is where the PDF goes. Throws when nothing was stored.
 */
async function addToLibrary(bibtex: string, entries: BibtexEntry[], parentId: string): Promise<string> {
    const capability = await props.ctx.capabilities.get("literature.fromBibtex");
    const created = (await capability?.invoke({
        containerId: props.ctx.containerId,
        bibtex,
        parentId
    })) as { ids?: string[] } | undefined;
    const ids = created?.ids ?? [];
    if (ids.length === 0) {
        throw new Error("That could not be stored as a source.");
    }
    emit("created", ids);
    props.ctx.ui.toast(
        ids.length === 1 ? `Added “${fromBibtex(entries[0]).title || "a source"}”` : `Added ${ids.length} sources`,
        { kind: "success" }
    );
    return ids[0];
}

/**
 * Fills the source this box is drawn in with the first entry (`applied`), and creates the rest beside
 * it; toasts what came of it, naming the lookup the fields came `from` when there was only one entry.
 */
async function fillThisSource(bibtex: string, entries: BibtexEntry[], from: string): Promise<void> {
    const first = fromBibtex(entries[0]);
    emit("applied", first.source, first.title);

    if (entries.length > 1) {
        const capability = await props.ctx.capabilities.get("literature.fromBibtex");
        const created = (await capability?.invoke({
            containerId: props.ctx.containerId,
            bibtex,
            parentId: props.ctx.container.value.parentId,
            skipFirst: true
        })) as { ids?: string[] } | undefined;
        const count = created?.ids?.length ?? 0;
        if (count > 0) {
            props.ctx.ui.toast(`Added ${count} more ${count === 1 ? "source" : "sources"}`, {
                kind: "success"
            });
        }
    } else if (from && from !== "bibtex") {
        props.ctx.ui.toast(`Filled in from the ${label(from)}`, { kind: "success" });
    }
}

async function run(): Promise<void> {
    const input = query.value.trim();
    if (!input || busy.value) {
        return;
    }
    state.value = "looking";
    message.value = "";
    hits.value = [];
    try {
        const answer = await bibtexFor(input);
        const { bibtex, from } = answer;
        const entries = parseBibtex(bibtex);
        if (entries.length === 0) {
            throw new Error("Nothing in that could be read as an entry.");
        }

        // Where the PDF goes at the end: the source this box just filled, or the first of the ones it
        // just made. Either way it must be a `literature` container — the service refuses to attach a
        // paper to anything else, which is the check saying which end was wrong.
        let pdfInto = props.ctx.containerId;

        if (props.createIn) {
            // A library: every entry becomes a source here, including the first, because there is no
            // record in front of the user for it to fill.
            pdfInto = await addToLibrary(bibtex, entries, props.createIn);
        } else {
            await fillThisSource(bibtex, entries, from);
        }

        query.value = "";
        state.value = "idle";

        // Last, and awaited rather than left running: while this box is still on screen it says what
        // is happening and refuses a second Add, and when it is not — the view swaps it out once the
        // source has fields — the toasts are what report the outcome.
        await fetchPdf(answer, pdfInto);
    } catch (error) {
        // Not an identifier: it may still be a title. The list replaces the error where there is one,
        // and the error stands where there is not.
        try {
            if (await searchFor(input)) {
                state.value = "idle";
                message.value = "";
                return;
            }
        } catch (searchError) {
            props.ctx.log.debug("the title search did not answer", { error: String(searchError) });
        }
        state.value = "failed";
        message.value = error instanceof Error ? error.message : String(error);
    }
}

function label(from: string): string {
    return { doi: "DOI", arxiv: "arXiv record", isbn: "ISBN", pmid: "PubMed record", url: "page" }[from] ?? from;
}

/**
 * Enter looks it up; Shift+Enter is a newline, because a pasted BibTeX entry is several lines and
 * this is the same box.
 */
function onKeydown(event: KeyboardEvent): void {
    if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        void run();
    }
}

function onEscape(event: KeyboardEvent): void {
    if (props.closable) {
        event.preventDefault();
        event.stopPropagation();
        emit("close");
    }
}

// --- a .bib file from the desktop -----------------------------------------------------------------

const dropping = ref(false);

function onDragOver(event: DragEvent): void {
    if (busy.value || !carriesFiles(event.dataTransfer)) {
        return;
    }
    // Both, and in this order, for the reason `LiteratureView` gives. Stopped as well, so that the
    // library around the box does not draw its own highlight around the one this box draws.
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer!.dropEffect = "copy";
    dropping.value = true;
}

function onDragLeave(event: DragEvent): void {
    // Moving onto the textarea inside is a `dragleave` too; only leaving the box ends the highlight.
    if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) {
        dropping.value = false;
    }
}

/**
 * A `.bib` dropped on the box.
 *
 * **In a library** every entry becomes a source here, skipping the ones already on the shelf — the
 * same path a drop on the library itself takes (`lib/import.ts`). **On a source** it is a paste: the
 * text goes through {@link run}, which fills this record with the first entry and puts the rest beside
 * it. A drop with no `.bib` in it on a source is left to bubble, because the page around the box
 * attaches PDFs and the box is part of the page.
 */
async function onDrop(event: DragEvent): Promise<void> {
    dropping.value = false;
    const files = [...(event.dataTransfer?.files ?? [])];
    if (busy.value || files.length === 0) {
        return;
    }
    if (!props.createIn && !files.some(isBibtexFile)) {
        return;
    }
    // Stopped, not only prevented: the page underneath would otherwise attach the file as well, and
    // without `preventDefault` the browser opens the dropped file in place of the application.
    event.preventDefault();
    event.stopPropagation();

    if (props.createIn) {
        state.value = "looking";
        message.value = "";
        try {
            const ids = await importBibtexFiles(props.ctx, files, props.createIn);
            if (ids.length > 0) {
                emit("created", ids);
            }
        } finally {
            state.value = "idle";
        }
        return;
    }

    const ignored = files.filter((file) => !isBibtexFile(file));
    if (ignored.length > 0) {
        props.ctx.ui.toast("Only .bib files can be imported here", {
            kind: "warning",
            description: ignored.map((file) => file.name).join(", ")
        });
    }
    const texts = await Promise.all(files.filter(isBibtexFile).map((file) => file.text()));
    query.value = texts.join("\n\n");
    await run();
}

/** Sample text under the box, so nobody has to guess what it accepts. */
const examples = "10.1145/3292500.3330701 · arXiv:1706.03762 · PMID:31452104 · 978-0-201-13447-6 · a link · a title";

const input = ref<HTMLTextAreaElement | { $el?: HTMLElement }>();

/**
 * For a host that *reveals* this box rather than always drawing it — a library's Add button. A box
 * that appears with the caret somewhere else is a box you have to click before you can paste into.
 */
defineExpose({
    focus(): void {
        const element = input.value;
        const node = element instanceof HTMLElement ? element : (element?.$el as HTMLElement | undefined);
        (node instanceof HTMLTextAreaElement ? node : node?.querySelector("textarea"))?.focus();
    }
});
</script>

<template>
    <section
        :class="
            cn(
                'flex max-w-[52rem] flex-col gap-1.5 rounded-md border border-border bg-[color-mix(in_oklch,var(--muted)_55%,transparent)]',
                dense ? 'px-2.5 py-2' : 'p-3',
                dropping && 'border-brand',
                props.class
            )
        "
        data-slot="import-box"
        :data-dropping="dropping || undefined"
        @keydown.esc="onEscape"
        @dragover="onDragOver"
        @dragleave="onDragLeave"
        @drop="onDrop"
    >
        <div class="flex items-center gap-2">
            <label
                class="min-w-0 flex-1 text-[0.75rem] font-medium text-muted-foreground"
                :for="`import-${ctx.containerId}`"
            >
                Paste a DOI, an arXiv id, an ISBN, a link or BibTeX — or type a title, or drop a .bib file
            </label>
            <!-- `-my-1`: an icon button is taller than the line of text it sits on, and the box should
                 not grow by the difference. -->
            <Button
                v-if="closable"
                variant="ghost"
                size="icon-sm"
                class="-my-1 -mr-1 size-6 flex-none text-muted-foreground"
                type="button"
                aria-label="Close"
                data-tip="Close"
                @click="emit('close')"
            >
                <Glyph name="close" :size="14" />
            </Button>
        </div>
        <div class="flex items-start gap-2">
            <Textarea
                :id="`import-${ctx.containerId}`"
                ref="input"
                v-model="query"
                class="flex-1 resize-none font-mono"
                :rows="dense ? 1 : 2"
                spellcheck="false"
                placeholder="10.1145/3292500.3330701"
                :disabled="busy"
                @keydown="onKeydown"
            />
            <Button size="sm" type="button" :disabled="busy" @click="run">
                {{ state === "looking" ? "Looking…" : "Add" }}
            </Button>
        </div>
        <!-- What a title matched, when the box was given one (ADR 0073). A list of candidates; the
             record itself is fetched when one is chosen. -->
        <ul v-if="hits.length > 0" class="flex list-none flex-col gap-0.5 p-0" data-testid="import-hits">
            <li v-for="hit in hits" :key="`${hit.from}:${hit.identifier}`">
                <button
                    class="w-full cursor-pointer rounded-[var(--radius)] border-0 bg-transparent px-2 py-1.5 text-left font-[inherit] hover:bg-accent hover:text-accent-foreground"
                    type="button"
                    :disabled="busy"
                    @click="pick(hit)"
                >
                    <span class="block text-[0.8125rem] font-medium">{{ hit.title }}</span>
                    <span class="block text-[0.75rem] text-muted-foreground">
                        {{ [hit.authors, hit.year, hit.venue].filter(Boolean).join(" · ") }}
                    </span>
                </button>
            </li>
        </ul>

        <p v-if="state === 'failed'" class="text-[0.75rem] text-destructive">{{ message }}</p>
        <!-- The citation is already on screen by now; this says the paper is still coming. -->
        <p v-else-if="attaching" class="text-[0.75rem] text-muted-foreground" data-testid="import-fetching">
            Fetching the PDF…
        </p>
        <p v-else-if="dropping" class="text-[0.75rem] text-muted-foreground">
            Drop a .bib file to import every entry in it
        </p>
        <p v-else class="text-[0.75rem] text-muted-foreground">{{ examples }}</p>
    </section>
</template>
