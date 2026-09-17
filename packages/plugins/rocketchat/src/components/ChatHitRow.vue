<script setup lang="ts">
import { avatarColours, initialsOf } from "../lib/avatar";
import { containerLoader, placeOfHit } from "../lib/hits";
import { isUpstream } from "../lib/upstream";
import { readMessage } from "../lib/config";
import { markWords, queryWords } from "@note/ui/lib/snippet";
import { MarkedText } from "@note/ui/snippet";
import { RelativeTime } from "@note/ui/time";
import type { ContainerSearchHit, HitLocation, HitRowContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, shallowRef, watch } from "vue";

/**
 * One chat message, drawn as a chat message (ADR 0059).
 *
 * The shell's own row is a good answer for anything whose hit is a container with a name — a
 * document, a folder, a wiki page. A chat message is not that: its "title" is its own first line, so
 * the shell's row prints the message twice, once as a heading and once as a snippet, and leaves out
 * the two things somebody scanning chat results is actually reading by. **Who said it, and when.**
 *
 * That is the whole of what this adds, beside the line every row has: where the thing is, said only
 * as far as the reader does not already know it (ADR 0064). The face is the same face the transcript
 * draws — the mirror's copy where there is one, initials in the mirror's own colours where there is
 * not — so a result list and the room it came from look like the same product.
 *
 * The container is fetched rather than carried on the hit, because the index has no idea what an
 * author is. `containerLoader` makes that one request for the whole page; until it answers, the row
 * draws what the hit has, which is the message and where it was said.
 */
const props = defineProps<{
    hit: ContainerSearchHit;
    ctx: HitRowContext;
    /**
     * Where the message was said, already relative to where the reader is standing (ADR 0064). The
     * shell works it out; this row picks the two levels of it a person would say out loud.
     */
    location: HitLocation;
    /** What was searched for, so the words can be marked in the names this row draws. */
    query?: string;
}>();
/** The query's words, marked in the names and places below; the snippet arrives marked already. */
const words = computed(() => queryWords(props.query ?? ""));

const container = shallowRef<Container>();

watch(
    () => props.hit.containerId,
    (id) => {
        container.value = undefined;
        // An upstream hit (ADR 0062) names the *searched* container, because the message it found has
        // never been mirrored and has no id here. Asking for it would be asking about the server.
        if (id && props.hit.type === "rocketchat-message") {
            void containerLoader(props.ctx)(id).then((found) => {
                if (props.hit.containerId === id && found?.type === "rocketchat-message") {
                    container.value = found;
                }
            });
        }
    },
    { immediate: true }
);

/**
 * A hit from the chat server rather than from the index (ADR 0062) carries its own author and time,
 * because the message it names has never been mirrored and has no container here to read them from.
 */
const upstream = computed(() => (isUpstream(props.hit.locator) ? props.hit.locator.upstream : undefined));

const info = computed(() => (container.value ? readMessage(container.value) : undefined));
const name = computed(() => info.value?.authorName || info.value?.username || upstream.value?.by || "");
const when = computed(() => info.value?.at || upstream.value?.at || "");
const colours = computed(() => avatarColours(info.value?.username ?? name.value, info.value?.authorName ?? ""));
const avatarUrl = computed(() => {
    /**
     * Only when the row is being drawn *inside* the server's own search panel.
     *
     * A panel on a room has the room's config, which has no faces in it; the palette and the start
     * page have no searched container at all and hand this plugin's own context instead. Fetching the
     * server per row to find a face would undo the batching this row exists inside, so initials are
     * the answer in all three — the documented fallback, drawn in the mirror's own colours, and not a
     * failure.
     */
    const server = "container" in props.ctx ? props.ctx.container.value : undefined;
    if (!server || server.type !== "rocketchat-server") {
        return "";
    }
    const avatars = (server.config as { avatars?: Record<string, string> } | null)?.avatars ?? {};
    const blobId = info.value ? avatars[info.value.username] : undefined;
    return blobId ? props.ctx.blobs.contentUrl(blobId, server.id) : "";
});

/**
 * The room this view is showing, which the shell cannot know (ADR 0064).
 *
 * A chat server is **one container** holding every room, so a panel attached to it is scoped to the
 * whole server whether the reader is looking at `#backlog` or at the empty state. `selected` is the
 * key `ChatView` keeps the open room under, and reading it here is reading the same ref: `view.ref` is
 * memoised per view, and the `ctx` a panel hands its rows is the mounted instance's own.
 *
 * Absent in the palette and the start page, whose `ctx` is this plugin's rather than a container's —
 * and correctly so, since neither of them is standing beside a conversation.
 */
const showing = "view" in props.ctx ? props.ctx.view.ref<string | undefined>("selected", undefined) : undefined;

const place = computed(() => placeOfHit(props.location, showing?.value));
</script>

<template>
    <div class="flex min-w-0 items-start gap-2" data-testid="chat-hit">
        <!-- The face is decoration in this row — the name beside it is the answer — so it never grows,
             and `leading-none` keeps it a circle rather than a line box with a face in it. -->
        <span
            class="inline-flex size-6 flex-none items-center justify-center overflow-hidden rounded-full text-[0.625rem] leading-none font-semibold"
            :style="{ background: colours.background, color: colours.foreground }"
            aria-hidden="true"
        >
            <img v-if="avatarUrl" :src="avatarUrl" alt="" class="size-full object-cover" />
            <template v-else>{{ initialsOf(name, info?.username ?? "") }}</template>
        </span>
        <!--
            **The body takes the rest of the row**, which is the whole of what makes the line below it
            work. Its default is `flex: 0 1 auto` — as wide as its content — so a short message left the
            column hugging the avatar in the left third of a 646px panel, and the time's `ml-auto` pushed
            it to the far edge of *that* rather than of the row.
        -->
        <span class="flex min-w-0 flex-1 flex-col gap-[0.05rem]">
            <!--
                Who, and where — and "where" shrinks to nothing as the reader gets closer to it
                (ADR 0064), so the same row reads "Anna · Rocket.Chat / #backlog" in the palette and
                "Anna" inside the room. The time goes to the far edge, where every chat client puts it
                and where it stops sitting between the two things being read together.
            -->
            <span class="flex min-w-0 items-baseline gap-[0.4rem] text-[0.75rem]">
                <MarkedText v-if="name" :text="markWords(name, words)" class="truncate font-semibold" />
                <!-- Where it was said gives up its width first (ADR 0064): it is context beside a name
                     that is the answer, so it ellipses rather than pushing the speaker out of a 340px
                     panel. -->
                <MarkedText
                    v-if="place"
                    :text="markWords(place, words)"
                    class="min-w-0 shrink-[9] truncate text-muted-foreground"
                />
                <!-- At the far edge, where a chat client puts it and where it is out of the way of the
                     two things being read together. -->
                <RelativeTime
                    v-if="when"
                    :value="when"
                    class="ml-auto flex-none pl-[0.4rem] whitespace-nowrap text-muted-foreground"
                />
            </span>
            <!-- Two lines and then an ellipsis. A chat message has no length limit and a result list
                 has twenty rows: one person's paragraph must not be the whole panel. -->
            <MarkedText
                v-if="hit.snippet"
                :text="hit.snippet"
                class="line-clamp-2 text-[0.8125rem] leading-[1.35] [overflow-wrap:anywhere]"
            />
            <span v-else class="line-clamp-2 text-[0.8125rem] leading-[1.35] [overflow-wrap:anywhere]">{{
                hit.title
            }}</span>
        </span>
    </div>
</template>
