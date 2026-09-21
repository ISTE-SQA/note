<script setup lang="ts">
import { Button } from "@note/ui/button";
import { ScrollArea } from "@note/ui/scroll-area";
import WikiBody from "../components/WikiBody.vue";
import { editedLabel, pageIndex, readCategoryIds, readPage, wikiUrl } from "../lib/config";
import { registerFinder } from "../lib/finder";
import { OutlineFrame, documentText } from "@note/editor-document";
import { maybeContainer } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container, RenderMode } from "@note/protocol";
import { computed, onMounted, ref, shallowRef, useTemplateRef } from "vue";

/**
 * One wiki page (§7.8): what the mirror translated, rendered by the platform's own renderer.
 *
 * The container's document holds markdown — the mirror converts the wikitext once, at mirror time
 * (`service/markdown.ts`) — so this component loads it, hands it to `WikiBody` and gets out of the
 * way. The document is never edited from here: the wiki is upstream and this is a mirror, so the page
 * is read, copied from, and linked to, and that is all.
 *
 * **`page` is for the site**, which opens onto its main page (`SiteView`): the context is the site's,
 * and the page drawn is another container. Without it the page is the container this view is mounted
 * for. Everything below reads {@link subject} and never `ctx.container` for that reason.
 */
const props = defineProps<{ ctx: ContainerContext; page?: Container }>();
/** Told when this view fetched its page, so a host holding the row (`SiteView`) can read it again. */
const emit = defineEmits<{ changed: [] }>();

const subject = computed(() => props.page ?? props.ctx.container.value);

const source = ref("");
const loading = ref(true);
const failure = ref("");
const refreshing = ref(false);
/**
 * This page is being checked against the wiki, and read again if it has moved — what opening it does.
 *
 * One flag for both because they are one request and one wait. It spins the button beside the title,
 * and only when there is nothing on screen yet does it become a sentence: a reader with a page in
 * front of them does not need to be told it is being checked, and does need to keep reading it.
 */
const fetching = ref(false);
const site = shallowRef<Container | undefined>(undefined);
/** Sibling pages, so a link to `Export pipeline` can find the container mirroring it. */
const siblings = shallowRef<Container[]>([]);

const info = computed(() => readPage(subject.value));
const externalUrl = computed(() => wikiUrl(site.value, info.value.wikiTitle));
const base = computed(() => {
    const url = (site.value?.config as { url?: unknown } | null)?.url;
    return typeof url === "string" ? url : "";
});

/** A wiki title to the container mirroring it, redirects included. Shared with the category view. */
const index = computed(() => pageIndex(siblings.value, site.value));

/**
 * The chips at the foot of the page, each with the folder mirroring it when there is one.
 *
 * A category is a folder of links to the pages filed under it, so a chip is a way *into* the rest of
 * the category rather than a label saying which one this is — which is what a category is for on the
 * wiki too. A category the mirror has not made a folder for stays a plain label: outside the window,
 * or categories turned off on this site, and either way there is nowhere to send anybody.
 */
const chips = computed(() =>
    info.value.categories.map((name) => ({ name, containerId: readCategoryIds(site.value)[name] }))
);

/**
 * Following a link: in this tab, with the tab's back button to return (`navigate`) — reading a wiki is
 * going from page to page, and a tab per page was a strip nobody could find anything in. `newTab` for
 * the gestures that ask for one.
 */
function open(containerId: string, newTab = false): void {
    props.ctx.ui.open(containerId, newTab ? undefined : { navigate: true });
}

/** The shell mounts embedded containers — a picture mirrored off the wiki is one. */
const embed = (containerId: string, element: HTMLElement, options?: { mode?: RenderMode; readonly?: boolean }) =>
    props.ctx.ui.embed(containerId, element, options);

let unsubscribe: (() => void) | undefined;

async function load(): Promise<void> {
    failure.value = "";
    try {
        const handle = await props.ctx.document(subject.value.id);
        await handle.ready;
        const text = documentText(handle.doc);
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
    const parentId = subject.value.parentId;
    if (!parentId) {
        return;
    }
    try {
        // The site is asked for through `maybeContainer`, and the siblings only once it answers.
        // A page can be shared on its own (ADR 0116), and then the site above it is not this
        // reader's to see: two 404s in the console for a view that is working, and the second of
        // them for a listing there was never any point asking for.
        const parent = await maybeContainer(props.ctx.containers, parentId);
        if (!parent) {
            return;
        }
        site.value = parent;
        siblings.value = (await props.ctx.containers.children(parentId, { limit: 500 })).items;
    } catch {
        // Link resolution is a nicety: without it the links go to the wiki, which is honest.
    }
}

async function refresh(): Promise<void> {
    refreshing.value = true;
    try {
        // No `permission` here on purpose: what this costs is the manifest's to say (`view`, for both
        // of this type's actions), and the platform reads it from there.
        await props.ctx.rpc({ containerId: subject.value.id, action: "refresh" });
        await Promise.all([load(), loadNeighbours()]);
        emit("changed");
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        refreshing.value = false;
    }
}

/**
 * Opening a page checks it against the wiki, and fetches it when it is behind (ADR 0023).
 *
 * Two things at once, and they are the same request because they are the same question. The tree's
 * rows come from the wiki's page *list*, so most of them have no text until somebody comes here; this
 * is that moment. And a page that *does* have text has it as of whenever it was last read, which is
 * the other half: the service asks the wiki for this one page's current revision, and reads it again
 * if somebody has edited it since. Nothing else is fetched either way — the links in the page are
 * other rows, and they do the same thing when somebody follows them, which is the difference between
 * a mirror and a crawler.
 *
 * It used to ask only when the row looked unfetched, from `config` the browser already had. That
 * config is written by the listing pass, so "is this the current revision?" was answered with an
 * answer up to five minutes old, and the reader had no way to ask for a newer one short of the button
 * beside the title — which re-lists the whole site to answer a question about one page. Now the page
 * on screen is the one the wiki has, and the sweep goes on being the thing that notices edits to
 * pages nobody is looking at.
 *
 * **"Current" means the pictures and the conversion too**, which `isMirrored` is where to read about:
 * a page whose text is the wiki's but whose files were never mirrored is fetched here as well, and so
 * is one converted by an older parser (`lib/config.ts`). The service decides all of that — this asks.
 *
 * The page on screen is **not** taken away while any of it happens. A stored page is a page somebody
 * can read, and replacing it with "Fetching this page from the wiki…" to go and check on it would be
 * a regression dressed as a feature — so the note below is shown only when there is nothing to show,
 * and so is a failure: a check that could not reach the wiki leaves the text exactly where it was.
 * When the fetch does land, the document's own subscription in {@link load} is what puts it on the
 * screen, so the words change under the reader without a reload and without them asking twice.
 */
async function syncWithWiki(): Promise<void> {
    fetching.value = true;
    try {
        const answer = (await props.ctx.rpc({ containerId: subject.value.id, action: "page" })) as {
            fetched?: boolean;
        };
        // Only when something actually arrived: this runs on every open, and `changed` costs the host
        // a re-read of the row (`SiteView`). A wiki nobody edited must be free to open.
        if (answer?.fetched) {
            await load();
            emit("changed");
        }
    } catch (error) {
        if (!source.value.trim()) {
            failure.value = error instanceof Error ? error.message : String(error);
        }
    } finally {
        fetching.value = false;
    }
}

/**
 * The drawn page, for the panel's own `Ctrl+F` (ADR 0113).
 *
 * The words are on the screen and the markdown they were rendered from is not, so what answers "where
 * in this page" is the tree — and only this instance has it. Registered the way the mail and chat
 * clients register a navigator: the container type holds the seam, the view holds the element.
 */
const bodyEl = useTemplateRef<HTMLElement>("bodyEl");

onMounted(() => {
    void load().then(syncWithWiki);
    void loadNeighbours();

    props.ctx.onDispose(
        registerFinder(props.ctx, {
            drawn() {
                const body = bodyEl.value;
                return body
                    ? {
                          body,
                          // The page's own scroller, found the way every other reveal in this repo
                          // finds one: `ScrollArea` puts the moving element behind this slot.
                          viewport:
                              (body.closest("[data-slot=scroll-area-viewport]") as HTMLElement | null) ?? undefined
                      }
                    : undefined;
            }
        })
    );
});

/** The four one-line states the page can be in instead of a page. */
const note = "px-6 py-5 text-muted-foreground select-none";
/**
 * The "checking now" spin, which is three utilities where it used to be a rule and a `@keyframes`.
 *
 * Tailwind ships `animate-spin`, and `motion-reduce` is the same media query the stylesheet spelled
 * out by hand — so ``.wiki-icon-button`[data-busy] svg`, `@keyframes wiki-spin` and the reduced-motion block
 * that went with them are gone. They were also written twice: mail and mediawiki had the same six
 * lines under different names, which is what a rule copied between plugins does.
 */
const BUSY = "data-[busy]:[&_svg]:animate-spin motion-reduce:[&_svg]:animate-none";
</script>

<template>
    <div class="flex h-full min-h-0 flex-col text-[0.9375rem]/[1.65] text-foreground" data-slot="wiki-page">
        <header
            v-if="ctx.mode !== 'embed'"
            class="flex items-start justify-between gap-2 border-b border-border px-4 py-3"
        >
            <div class="min-w-0">
                <h1 class="text-lg/[1.3] font-semibold">{{ info.wikiTitle }}</h1>
                <p
                    class="mt-[0.15rem] flex flex-wrap gap-3 text-xs/[1.65] text-muted-foreground [&_a]:underline [&_a]:underline-offset-2"
                >
                    <span v-if="info.editedAt">Edited on the wiki {{ editedLabel(info.editedAt) }}</span>
                    <span v-if="info.revisionId" class="tabular-nums">revision {{ info.revisionId }}</span>
                    <!-- The one link that deliberately leaves: the wiki is where this page is written. -->
                    <a v-if="externalUrl" :href="externalUrl" target="_blank" rel="noreferrer noopener">
                        Open on the wiki
                    </a>
                </p>
            </div>
            <!--
                An icon, like the mail toolbar's, and for the same reason: the service checks every
                site on its own timer with nothing open, so this is "do it now" rather than the way a
                page arrives. A labelled button beside the title read as the way to get the content.
            -->
            <Button
                :class="[BUSY, 'size-8 shrink-0 text-muted-foreground']"
                variant="ghost"
                size="icon"
                type="button"
                :disabled="refreshing || fetching"
                :data-busy="refreshing || fetching || undefined"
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

        <p v-if="failure" :class="[note, 'text-destructive select-text']">{{ failure }}</p>
        <p v-else-if="loading" :class="note">Loading…</p>
        <!-- Said plainly, because it is the truth and it only happens once per page: the tree lists
             the wiki, and reading a page is what fetches it. -->
        <p v-else-if="fetching && !source.trim()" :class="note">Fetching this page from the wiki…</p>
        <p v-else-if="!source.trim()" :class="note">This page is empty on the wiki.</p>
        <!-- The outline only in a tab of its own: an embedded page is a box in somebody else's. -->
        <OutlineFrame v-else :source="ctx.mode === 'full' ? source : ''">
            <ScrollArea class="min-h-0 flex-1">
                <div ref="bodyEl" class="pb-12">
                    <WikiBody :source="source" :base="base" :index="index" :open="open" :embed="embed" />
                    <!-- Under the page and lined up with it: the same `note-measured` column the body
                     is drawn in, because a rule that stops short of the text above it reads as a
                     rule belonging to something else. -->
                    <p
                        v-if="chips.length > 0"
                        class="note-measured mt-8 flex flex-wrap gap-[0.35rem] border-t border-border pt-3"
                    >
                        <template v-for="chip in chips" :key="chip.name">
                            <!-- A button rather than a styled span when there is somewhere to go, so it is
                             reachable by keyboard and announced as the control it is. -->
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
                </div>
            </ScrollArea>
        </OutlineFrame>
    </div>
</template>
