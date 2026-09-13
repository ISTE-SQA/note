<script setup lang="ts">
import PageView from "./PageView.vue";
import { maybeContainer } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, ref, shallowRef, watch } from "vue";

/**
 * A wiki site, opened: its **main page** (§7.8).
 *
 * A site used to be `structural` — a click expanded the row and there was nothing to open — which made
 * a wiki the one place in the product where the first thing you see is a list of two hundred titles.
 * MediaWiki has an answer to "where does this wiki start", and it is the page the wiki itself opens
 * on: `siteinfo`'s `mainpage`. The mirror resolves it on every listing pass and records the row as
 * `mainPageId` on the site (`service/mirror.ts`), so this is a lookup and a `PageView`, and the page
 * list is still one chevron away in the tree, the way a category's members are.
 *
 * The page is drawn with the *site's* context, which is what makes this tab the site's: its title,
 * its menu (Fetch every page…), and `Ctrl+F` finding words in what is on screen.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const config = computed(() => (props.ctx.container.value.config as Record<string, unknown> | null) ?? {});
const mainPageId = computed(() => (typeof config.value.mainPageId === "string" ? config.value.mainPageId : undefined));
/** Whether a listing pass has run at all: before one, "no main page" is not yet known. */
const listed = computed(() => typeof config.value.lastCheckedAt === "string");

const page = shallowRef<Container | undefined>(undefined);
const looking = ref(false);

async function read(id: string | undefined): Promise<void> {
    if (!id) {
        page.value = undefined;
        return;
    }
    looking.value = true;
    try {
        // `maybeContainer`: a site can be shared while the page it opens onto is not visible to this
        // reader, and that is "no main page to show" rather than an error in the console.
        page.value = await maybeContainer(props.ctx.containers, id);
    } finally {
        looking.value = false;
    }
}

watch(mainPageId, (id) => void read(id), { immediate: true });

const note = "px-6 py-5 text-muted-foreground select-none";
</script>

<template>
    <PageView v-if="page" :key="page.id" :ctx="ctx" :page="page" @changed="read(mainPageId)" />
    <p v-else-if="looking" :class="note">Loading…</p>
    <p v-else-if="!listed" :class="note">Reading the page list from the wiki…</p>
    <p v-else :class="note">This wiki has no main page to open. Its pages are under it in the tree.</p>
</template>
