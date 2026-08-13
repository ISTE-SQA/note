<script setup lang="ts">
import WikiPage from "./WikiPage.vue";
import { editedLabel, normaliseTitle, readPage, readRedirects, wikiUrl } from "./config";
import { parseWikitext, type WikiPageAst } from "./wikitext";
import { CONTENT } from "@note/editor-document";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onMounted, ref, shallowRef } from "vue";

/**
 * One wiki page (§7.8): the mirrored wikitext, rendered by our own renderer.
 *
 * The wikitext lives in the container's CRDT document, which is what the mirror wrote and what the
 * platform indexes; this component reads it, parses it once, and re-parses when the mirror writes
 * again. The document is never edited from here — the wiki is upstream and this is a mirror, so the
 * page is read, copied from, and linked to, and that is all.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const source = ref("");
const loading = ref(true);
const failure = ref("");
const refreshing = ref(false);
const site = shallowRef<Container | undefined>(undefined);
/** Sibling pages, so `[[Export pipeline]]` can find the container mirroring it. */
const siblings = shallowRef<Container[]>([]);

const info = computed(() => readPage(props.ctx.container.value));
const ast = computed<WikiPageAst>(() => parseWikitext(source.value));
const externalUrl = computed(() => wikiUrl(site.value, info.value.wikiTitle));

/**
 * A wiki title to the container mirroring it.
 *
 * Redirects are followed once — the mirror records where each one points instead of storing a page
 * whose entire content is the name of another page — so `[[Wiki]]` lands on `Note (software)` the way
 * it does on the wiki itself.
 */
const index = computed(() => {
    const map = new Map<string, string>();
    for (const container of siblings.value) {
        map.set(normaliseTitle(readPage(container).wikiTitle), container.id);
    }
    const redirects = readRedirects(site.value);
    for (const [from, to] of Object.entries(redirects)) {
        const target = map.get(normaliseTitle(to));
        if (target) {
            map.set(normaliseTitle(from), target);
        }
    }
    return map;
});

function resolve(target: string): string | undefined {
    return target ? index.value.get(normaliseTitle(target)) : undefined;
}

function open(containerId: string): void {
    props.ctx.ui.open(containerId);
}

let unsubscribe: (() => void) | undefined;

async function load(): Promise<void> {
    failure.value = "";
    try {
        const handle = await props.ctx.document(props.ctx.containerId);
        await handle.ready;
        const text = handle.doc.getText(CONTENT);
        source.value = text.toString();
        // The mirror rewrites this document on every change upstream; subscribing is how a page open
        // on screen updates without anybody pressing anything. "Check now" loads again, so drop the
        // previous subscription rather than ending up with one per press.
        unsubscribe?.();
        unsubscribe = handle.doc.subscribe(() => {
            source.value = text.toString();
        });
        props.ctx.onDispose(() => unsubscribe?.());
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

async function loadNeighbours(): Promise<void> {
    const parentId = props.ctx.container.value.parentId;
    if (!parentId) {
        return;
    }
    try {
        const [parent, page] = await Promise.all([
            props.ctx.containers.get(parentId),
            props.ctx.containers.children(parentId, { limit: 500 })
        ]);
        site.value = parent;
        siblings.value = page.items;
    } catch {
        // Link resolution is a nicety: without it the links render as unmirrored, which is honest.
    }
}

async function refresh(): Promise<void> {
    refreshing.value = true;
    try {
        await props.ctx.rpc({ containerId: props.ctx.containerId, action: "refresh" });
        await Promise.all([load(), loadNeighbours()]);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        refreshing.value = false;
    }
}

onMounted(() => {
    void load();
    void loadNeighbours();
});
</script>

<template>
    <div class="wiki" data-slot="wiki-page">
        <header v-if="ctx.mode !== 'embed'" class="wiki-head">
            <div class="wiki-head-text">
                <h1 class="wiki-title">{{ info.wikiTitle }}</h1>
                <p class="wiki-sub">
                    <span v-if="info.editedAt">Edited on the wiki {{ editedLabel(info.editedAt) }}</span>
                    <span v-if="info.revisionId" class="wiki-revision">revision {{ info.revisionId }}</span>
                    <!-- The one link that deliberately leaves: the wiki is where this page is written. -->
                    <a v-if="externalUrl" :href="externalUrl" target="_blank" rel="noreferrer noopener">
                        Open on the wiki
                    </a>
                </p>
            </div>
            <button class="wiki-button" type="button" :disabled="refreshing" @click="refresh">
                {{ refreshing ? "Checking…" : "Check now" }}
            </button>
        </header>

        <p v-if="failure" class="wiki-note wiki-note-bad">{{ failure }}</p>
        <p v-else-if="loading" class="wiki-note">Loading…</p>
        <p v-else-if="ast.blocks.length === 0 && !ast.redirectTo" class="wiki-note">This page is empty on the wiki.</p>
        <WikiPage v-else :ast="ast" :resolve="resolve" :open="open" />
    </div>
</template>
