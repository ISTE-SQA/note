<script setup lang="ts">
import { parseBibtex } from "./bibtex";
import { fromBibtex, type SourceFields } from "./model";
import type { ContainerContext } from "@note/plugin-api";
import { ref } from "vue";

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
 */
const props = defineProps<{ ctx: ContainerContext; dense?: boolean }>();
const emit = defineEmits<{ applied: [source: SourceFields, title: string] }>();

const query = ref("");
const state = ref<"idle" | "looking" | "failed">("idle");
const message = ref("");

interface LookupAnswer {
    ok?: boolean;
    bibtex?: string;
    from?: string;
    message?: string;
}

async function bibtexFor(input: string): Promise<{ bibtex: string; from: string }> {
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
    return { bibtex: answer.bibtex, from: answer.from ?? "" };
}

async function run(): Promise<void> {
    const input = query.value.trim();
    if (!input || state.value === "looking") {
        return;
    }
    state.value = "looking";
    message.value = "";
    try {
        const { bibtex, from } = await bibtexFor(input);
        const entries = parseBibtex(bibtex);
        if (entries.length === 0) {
            throw new Error("Nothing in that could be read as an entry.");
        }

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
                props.ctx.ui.toast(`Added ${count} more ${count === 1 ? "source" : "sources"}`, { kind: "success" });
            }
        } else if (from && from !== "bibtex") {
            props.ctx.ui.toast(`Filled in from the ${label(from)}`, { kind: "success" });
        }

        query.value = "";
        state.value = "idle";
    } catch (error) {
        state.value = "failed";
        message.value = error instanceof Error ? error.message : String(error);
    }
}

function label(from: string): string {
    return { doi: "DOI", arxiv: "arXiv record", isbn: "ISBN", url: "page" }[from] ?? from;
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

/** Sample text under the box, so nobody has to guess what it accepts. */
const examples = "10.1145/3292500.3330701 · arXiv:1706.03762 · 978-0-201-13447-6 · a link · a BibTeX entry";
</script>

<template>
    <section class="import" :class="{ 'is-dense': dense }">
        <label class="import-label" :for="`import-${ctx.containerId}`">
            Paste a DOI, an arXiv id, an ISBN, a link, or BibTeX
        </label>
        <div class="import-row">
            <textarea
                :id="`import-${ctx.containerId}`"
                v-model="query"
                class="import-input"
                :rows="dense ? 1 : 2"
                spellcheck="false"
                placeholder="10.1145/3292500.3330701"
                :disabled="state === 'looking'"
                @keydown="onKeydown"
            ></textarea>
            <button class="literature-button is-primary" type="button" :disabled="state === 'looking'" @click="run">
                {{ state === "looking" ? "Looking…" : "Add" }}
            </button>
        </div>
        <p v-if="state === 'failed'" class="import-error">{{ message }}</p>
        <p v-else class="import-hint">{{ examples }}</p>
    </section>
</template>
