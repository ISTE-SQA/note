<script setup lang="ts">
import { Button } from "@note/ui/button";
import { ContainerList, ListSearch, usePagedChildren } from "@note/ui/container-list";
import WikiBody from "../components/WikiBody.vue";
import { editedLabel, pageIndex, readCategory, readCategoryIds, wikiUrl } from "../lib/config";
import { maybeContainer } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onMounted, ref, shallowRef } from "vue";

/**
 * One wiki category (§7.8): what the wiki says it is for, and what is filed under it.
 *
 * **A category is a page as well as a folder**, which is the thing the mirror used to drop. It exists
 * the moment some page names it — most categories are nothing but filing — but a wiki that is looked
 * after also has a `Category:` page saying what belongs here, what the neighbouring categories are
 * for, and which member to read first. So this draws both, in the order a reader wants them: the
 * description at the top, the members underneath, and the rest of the category still on the wiki.
 *
 * **The listing is `@note/ui`'s** (ADR 0026), the same component the directory and the platform's own
 * listing draw — searching, paging and windowing included, none of which is worth a second opinion.
 * What is this plugin's is the `lead`: the prose, its links resolved to the containers mirroring
 * them, and the chips for the categories this category is itself filed under.
 *
 * The members are `link` containers, and the listing draws each one as what it points at (`§2.3`), so
 * a row here is the page it names — with the chain badge that says it is a link, exactly as in the
 * tree.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const windowed = computed(() => props.ctx.mode === "full");
const info = computed(() => readCategory(props.ctx.container.value));

const site = shallowRef<Container | undefined>(undefined);
/** The site's pages, so a link in the description finds the container mirroring it. */
const pages = shallowRef<Container[]>([]);
const refreshing = ref(false);
const failure = ref("");

const externalUrl = computed(() => wikiUrl(site.value, `Category:${info.value.name}`));
const base = computed(() => {
    const url = (site.value?.config as { url?: unknown } | null)?.url;
    return typeof url === "string" ? url : "";
});

/** A wiki title to the container mirroring it, redirects followed. The page view's own index. */
const index = computed(() => pageIndex(pages.value, site.value));

/**
 * The categories this category is filed under, as chips — `[[Category:Software]]` on the page of
 * `Platform`. The same shape a page's chips have, and for the same reason: a chip is a way *up* the
 * wiki's category graph rather than a label. One with no folder mirroring it stays a plain label.
 */
const chips = computed(() =>
    info.value.categories.map((name) => ({ name, containerId: readCategoryIds(site.value)[name] }))
);

/**
 * How much of the category is actually here, which is not all of it.
 *
 * It belongs to the *list*, not to the header above the prose: the mirror keeps a window of the wiki
 * and a category spans the whole of it, so "4 here, 12 on the wiki" is a caption on what follows
 * rather than a fact about the category page.
 */
const held = computed(() => {
    const here = Math.max(info.value.linked, 0);
    // "Members", not "pages": a subcategory is filed under a category too, and the wiki counts it.
    const members = `${here} ${here === 1 ? "member" : "members"}`;
    return info.value.size > here ? `${here} of ${info.value.size} members · the rest is on the wiki` : members;
});

const { items, status, query, busy, hasMore, loadMore, reload, dispose } = usePagedChildren(
    (options) =>
        props.ctx.containers
            .children(props.ctx.containerId, {
                limit: 500,
                ...(options.after ? { after: options.after } : {}),
                ...(options.query ? { query: options.query } : {})
            })
            .then((page) => ({ items: page.items, next: page.nextCursor ?? undefined })),
    {
        onError: (error) => props.ctx.log.warn("could not list a category's members", { error: String(error) }),
        // Every member is a `link`, so without this the listing is a column of rows saying "link".
        resolveLinks: (ids) => props.ctx.containers.many(ids)
    }
);

/**
 * The count beside the search box, once it is the whole answer.
 *
 * Held back while pages are still arriving, for the reason the listing holds it back: `items.length`
 * is how far the paging has got, and printing it mid-flight is a half-truth that reads as a total.
 */
const matches = computed(() => (hasMore.value ? undefined : items.value.length));

/**
 * How many members an embed draws before it says how many more there are and offers the category.
 *
 * An embed has no window to fill — it is as tall as its content inside somebody else's document — and
 * it used to take the whole category for that reason, every page, into the document quoting it. The
 * same rule the directory follows: one page fetched, a few dozen rows drawn, and the rest a click away.
 */
const EMBED_ROWS = 50;

/**
 * Following a link: in this tab, with the tab's back button to return (`navigate`) — reading a wiki is
 * going from page to page, and a tab per page was a strip nobody could find anything in. `newTab` for
 * the gestures that ask for one.
 */
function open(containerId: string, newTab = false): void {
    props.ctx.ui.open(containerId, newTab ? undefined : { navigate: true });
}

function openAll(): void {
    props.ctx.ui.open(props.ctx.containerId, { exact: true });
}

/**
 * The site above this folder, for the wiki's URL and for resolving the links in the description.
 *
 * Two levels up: a category sits in the `Categories` drawer, which sits under the site. The site's
 * pages are only asked for when there is prose that might link to one — a category with no
 * description page, which is most of them, costs one request rather than two.
 */
async function loadSite(): Promise<void> {
    const drawerId = props.ctx.container.value.parentId;
    if (!drawerId) {
        return;
    }
    try {
        // `maybeContainer`, twice: a category can be shared on its own (ADR 0116), and then neither
        // the drawer nor the site above it is this reader's to see. That is a link this view will not
        // draw, not an error — and asking with `get` made it two red 404s in the console.
        const drawer = await maybeContainer(props.ctx.containers, drawerId);
        if (!drawer?.parentId) {
            return;
        }
        site.value = await maybeContainer(props.ctx.containers, drawer.parentId);
        if (site.value && info.value.description) {
            const page = await props.ctx.containers.children(drawer.parentId, { limit: 500 });
            pages.value = page.items;
        }
    } catch {
        // Link resolution is a nicety: without it the links go to the wiki, which is honest.
    }
}

/**
 * "Check the wiki now", which for a category means the same pass it means anywhere else on the site.
 *
 * A category's description and its membership both arrive from the listing pass — neither is fetched
 * because somebody opened this, the way a page's text is — so this is the button that makes a wiki
 * edited a minute ago show up here without waiting five for the timer.
 */
async function refresh(): Promise<void> {
    refreshing.value = true;
    failure.value = "";
    try {
        await props.ctx.rpc({ containerId: props.ctx.containerId, action: "refresh" });
        await Promise.all([loadSite(), reload()]);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        refreshing.value = false;
    }
}

/**
 * Kept live, coalesced: one mirror pass files a whole category, which is one event per link.
 */
let reloadTimer: ReturnType<typeof setTimeout> | undefined;

const unsubscribe = props.ctx.containers.onChanged((event) => {
    const affectsThisCategory =
        event.parentId === props.ctx.containerId ||
        event.containerId === props.ctx.containerId ||
        items.value.some((child) => child.id === event.containerId);
    if (!affectsThisCategory) {
        return;
    }
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => void reload(), 50);
});

props.ctx.onDispose(() => {
    clearTimeout(reloadTimer);
    unsubscribe();
    dispose();
});

onMounted(() => {
    void loadSite();
});

/** The refresh icon's spin — the same three utilities the page view uses, for the same button. */
const BUSY = "data-[busy]:[&_svg]:animate-spin motion-reduce:[&_svg]:animate-none";
</script>

<template>
    <section
        class="flex flex-col bg-background text-foreground data-[mode=full]:h-full data-[mode=full]:min-h-0"
        :data-mode="ctx.mode"
        data-testid="wiki-category"
    >
        <header
            v-if="ctx.mode !== 'embed'"
            class="flex shrink-0 items-start justify-between gap-2 border-b border-border px-4 py-3"
        >
            <div class="min-w-0">
                <h1 class="text-lg/[1.3] font-semibold">{{ info.name }}</h1>
                <p
                    class="mt-[0.15rem] flex flex-wrap gap-3 text-xs/[1.65] text-muted-foreground [&_a]:underline [&_a]:underline-offset-2"
                >
                    <!-- Nothing about the membership here: the counts caption the list itself, and
                         saying them twice on one screen made neither of them mean anything. -->
                    <span v-if="info.editedAt">Described on the wiki {{ editedLabel(info.editedAt) }}</span>
                    <!-- The one link that deliberately leaves: the category is written on the wiki. -->
                    <a v-if="externalUrl" :href="externalUrl" target="_blank" rel="noreferrer noopener">
                        Open on the wiki
                    </a>
                </p>
            </div>
            <Button
                :class="[BUSY, 'size-8 shrink-0 text-muted-foreground']"
                variant="ghost"
                size="icon"
                type="button"
                :disabled="refreshing"
                :data-busy="refreshing || undefined"
                aria-label="Check the wiki for changes now"
                data-tip="Check the wiki for changes now — the server checks on its own every five minutes"
                @click="refresh"
            >
                <!-- Inline rather than an icon font: a plugin's asset budget is its own bundle. -->
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                    <path
                        d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                    />
                </svg>
            </Button>
        </header>

        <p v-if="failure" class="shrink-0 px-4 py-3 text-sm text-destructive">{{ failure }}</p>

        <ContainerList
            v-model:query="query"
            :class="windowed && 'min-h-0 flex-1'"
            :items="items"
            :status="status"
            :windowed="windowed"
            :has-more="hasMore"
            :busy="busy"
            :searchable="false"
            :limit="windowed ? undefined : EMBED_ROWS"
            empty-title="Nothing filed here is mirrored"
            empty-hint="The mirror keeps a window of the wiki, and none of this category's pages are in it. The category itself is on the wiki."
            @open="open($event.id)"
            @more="loadMore"
            @retry="reload"
            @open-all="openAll"
        >
            <!--
                What the wiki says this category is for, above what is in it. A description is read
                once and a list is used, so it scrolls away with the rows rather than standing over
                them — and it is absent altogether for a category nobody wrote a page for, which is
                the ordinary kind.
            -->
            <template #lead>
                <div v-if="info.description" class="text-[0.9375rem]/[1.65]" data-testid="wiki-category-description">
                    <WikiBody :source="info.description" :base="base" :index="index" :open="open" :column="false" />
                </div>
                <p v-if="chips.length > 0" class="flex flex-wrap gap-[0.35rem]">
                    <template v-for="chip in chips" :key="chip.name">
                        <!-- A button where there is somewhere to go, so it is reachable by keyboard
                             and announced as the control it is; a label where there is not. -->
                        <button
                            v-if="chip.containerId"
                            type="button"
                            class="cursor-pointer rounded-full border border-border px-[0.55rem] py-[0.15rem] text-xs/[1.65] text-muted-foreground hover:border-foreground/40 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                            @click="open(chip.containerId, $event.ctrlKey || $event.metaKey)"
                            @auxclick="$event.button === 1 && open(chip.containerId, true)"
                        >
                            {{ chip.name }}
                        </button>
                        <span
                            v-else
                            class="rounded-full border border-border px-[0.55rem] py-[0.15rem] text-xs/[1.65] text-muted-foreground"
                            >{{ chip.name }}</span
                        >
                    </template>
                </p>

                <!--
                    Where the page stops and the list starts, said with a rule and a heading rather
                    than left for the reader to work out from a change of type size. The search box is
                    part of *this* — it searches the members, not the prose — which is why it is here
                    and not pinned above the description, where it read as a search of the page.
                -->
                <div class="mt-3 flex flex-wrap items-end justify-between gap-x-4 gap-y-2 border-t border-border pt-4">
                    <div class="min-w-0">
                        <h2 class="text-sm/[1.4] font-semibold select-none">In this category</h2>
                        <p class="mt-0.5 text-xs/[1.65] tabular-nums text-muted-foreground">{{ held }}</p>
                    </div>
                    <!--
                        The listing's own field, placed by this view instead of drawn by it: same
                        component, same `query`, same server-side answer — see `searchable` above.
                        Narrow, because it belongs to the heading beside it rather than to the pane.
                    -->
                    <ListSearch
                        v-model="query"
                        class="w-full sm:w-64"
                        placeholder="Search this category"
                        :matches="matches"
                        :busy="busy"
                    />
                </div>
            </template>

            <!--
                What the row is, where that is not "a page of this wiki". The default is the raw type
                name against every row, which in here is `mediawiki-page` four hundred times — the one
                thing every member of a category has in common. A subcategory is the distinction worth
                drawing, and it is the one the wiki draws too.
            -->
            <template #meta="{ item }">
                <!-- Always an element, never a `v-if`: a slot whose content is only a comment counts
                     as empty in Vue, and the listing draws its default — the raw type — instead. -->
                <span class="shrink-0 text-xs text-muted-foreground">
                    {{ item.type === "mediawiki-category" ? "Subcategory" : "" }}
                </span>
            </template>

            <!-- The shell's glyph for the row, not a shape of this plugin's own. -->
            <template #icon="{ item }">
                <component
                    :is="ctx.ui.containerIcon(item)"
                    class="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                />
            </template>
        </ContainerList>
    </section>
</template>
