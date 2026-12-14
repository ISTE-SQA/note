<script setup lang="ts">
import { ContainerList, usePagedChildren } from "@note/ui/container-list";
import { logger } from "@/lib/logger";
import { connection } from "@/lib/connection";
import { containerIcon } from "@/components/sidebar/icons";
import { openContainer } from "@/components/search/navigate";
import { containersById, findContainers, listChildrenPage } from "@/state/containers";
import { describeType } from "@/state/container-types";
import type { Container } from "@note/protocol";
import { computed, onBeforeUnmount } from "vue";

/**
 * What is inside a structural container the platform lists **itself**.
 *
 * A `structural` type is a place in the tree: a wiki's categories, a calendar's months, a chat
 * server's people. Until now the shell took "structural, and its plugin draws nothing" to mean there
 * was nothing worth opening, and said so — *"Its contents are in the sidebar"* — which is true and is
 * not an answer. A folder is a thing you point at, and the sidebar is a column about four hundred
 * pixels wide; being told to go and read a long list there instead is the shell declining to do the
 * one thing it was asked.
 *
 * So the platform draws the listing for them, and it is **the same listing a directory gets**
 * (`@note/ui/container-list`) rather than one that resembles it. These places differ from a directory
 * in who fills them, which is not a difference the person looking at one can see.
 *
 * **Not a core view** (`core-views.ts`), which is keyed by container type and is a list of the four
 * types the *platform itself* creates. This is the opposite question — anything structural whose
 * plugin has no view — so it is chosen by {@link ContainerHost} from the answer the plugin gave,
 * after asking it. A plugin that grows a view of its own takes the pane back by existing, with
 * nothing to unregister.
 */
const props = defineProps<{ containerId: string }>();

const container = computed(() => containersById.get(props.containerId));
const typeLabel = computed(() => describeType(container.value?.type)?.label.toLowerCase() ?? "container");

/*
 * A page at a time from the server, with its own filter, order and keyset (ADR 0135). A search is a
 * reload rather than a filter over what happens to be on screen, and a generation guards against a slow
 * answer for "bar" landing on top of the rows for "barn".
 *
 * One read, answered by whoever holds the level (ADR 0135): a desktop window's copy when it has it in
 * full, so a folder of five hundred rows this machine is holding is drawn without the network. What
 * changes afterwards arrives on the socket, below.
 */
const { items, absorb, status, query, sort, direction, busy, hasMore, loadMore, reload, dispose } = usePagedChildren(
    (options) =>
        listChildrenPage(props.containerId, { limit: 500, ...options }).then((page) => ({
            items: page.items,
            next: page.nextCursor ?? undefined
        })),
    {
        onError: (error) => logger.warn("could not list a container's children", props.containerId, error),
        // One batch for every link on the page, and a target the reader may not see is simply absent.
        resolveLinks: (ids) => findContainers([...ids])
    }
);

/**
 * Kept live from the socket, from the rows themselves (ADR 0103).
 *
 * This listens directly rather than reading the tree store, because the store holds what the
 * *sidebar* has expanded. A pane showing a level nobody has opened in the tree — which is the normal
 * case for a container reached from a search hit — has no entry there to watch.
 *
 * **A row already on screen is corrected in place**, which is most of what arrives: a rename in
 * another tab, a mirror rewriting a title, a colour change. That used to be a debounced reload of
 * the whole level — the page in hand thrown away and re-fetched to learn one new title — and now it
 * is an assignment. So is a row that is the **target** of a link on screen: a wiki category is made of
 * links, and a page renamed or trashed elsewhere changes what its link row draws without the link
 * itself changing at all (`absorb` applies both).
 *
 * A row that is **new** to this level still reloads, and that is not laziness. This listing is paged
 * and ordered by whatever the person chose, possibly filtered by a query typed into it; where a new
 * container belongs in that is a question only the server's own listing can answer, and guessing it
 * would put rows in the wrong place or show them past the end of a page that has not been fetched.
 * Debounced for the reason it always was: a mirror filling a folder is hundreds of frames.
 */
let reloadTimer: ReturnType<typeof setTimeout> | undefined;

function reloadSoon(): void {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => void reload(), 50);
}

const unsubscribe = connection.on((message) => {
    if (message.channel !== "sync" || message.type !== "containers") {
        return;
    }
    const unplaced = absorb(message, (row) => row.parentId === props.containerId);
    if (unplaced.length === 0) {
        return;
    }
    reloadSoon();
});

onBeforeUnmount(() => {
    clearTimeout(reloadTimer);
    unsubscribe();
    dispose();
});

/**
 * Opening a child means whatever the shell says it means everywhere else — a tab for a document, this
 * same listing for another place. `openContainer` is the one door. A **temporary** tab, as a click on
 * anything inside a view is (ADR 0028), and as the directory plugin's own listing opens one.
 */
function open(child: Container): void {
    void openContainer(child.id, { exact: true, preview: true });
}
</script>

<template>
    <section class="flex h-full min-h-0 flex-col bg-background text-foreground" data-testid="container-listing">
        <ContainerList
            v-model:query="query"
            v-model:sort="sort"
            v-model:direction="direction"
            class="h-full"
            :items="items"
            :status="status"
            :windowed="true"
            :has-more="hasMore"
            :busy="busy"
            :search-placeholder="`Search this ${typeLabel}`"
            empty-title="Nothing in here yet"
            :empty-hint="`This ${typeLabel} holds other containers, and has none yet.`"
            @open="open"
            @more="loadMore"
            @retry="reload"
        >
            <template #icon="{ item }">
                <component :is="containerIcon(item)" class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </template>
        </ContainerList>
    </section>
</template>
