<script setup lang="ts">
import MessageBody from "../components/MessageBody.vue";
import { provideCustomEmoji } from "../lib/custom-emoji";
import PersonCard from "../components/PersonCard.vue";
import { readPeople, type Person } from "../lib/people";
import { avatarColours, initialsOf } from "../lib/avatar";
import { faceBackground, pictureLoaded } from "../lib/face";
import ReactionMark from "../components/ReactionMark.vue";
import { fullLabel, readAvatars, readMessage, speakerName, stampLabel } from "../lib/config";
import { recordBodies, settledBodies, wantedBodies, type BodyEntry } from "../lib/bodies";
import { maybeContainer } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";

/**
 * One message on its own — what a search hit opens, and what an embed of one in a document is.
 *
 * It says who, when and where, because out of the room it has lost all three: in the conversation the
 * run of messages above it supplies the person and the channel header supplies the place, and here
 * there is nothing above it.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const info = computed(() => readMessage(props.ctx.container.value));
const room = shallowRef<Container>();

/**
 * The room this view is being read in, when it is embedded in one: the nearest `data-chat-room`
 * outside it (`Conversation`), found by walking out from the shadow host it is mounted in and across
 * every shadow root in the way — a quote in the transcript is one root down, one in a thread or the
 * composer two or three.
 *
 * A message quoted in its own room does not say "in #general" under the header that already says so;
 * one quoted in another room, or in a document, still does.
 */
function readIn(): string | undefined {
    let node: Node | null = props.ctx.root.host;
    for (let steps = 0; node && steps < 200; steps += 1) {
        if (node instanceof ShadowRoot) {
            node = node.host;
            continue;
        }
        if (!(node instanceof HTMLElement)) {
            return undefined;
        }
        const id = node.dataset.chatRoom;
        if (id) {
            return id;
        }
        // `getRootNode()` of a detached element is that element: stop rather than spin.
        const next: Node = node.parentElement ?? node.getRootNode();
        node = next === node ? null : next;
    }
    return undefined;
}
const readHere = ref<string>();
const roomShown = computed(() => (room.value && room.value.id !== readHere.value ? room.value : undefined));
const server = shallowRef<Container>();
// The server's custom emoji, for the text, the reactions and the picker under this view.
provideCustomEmoji(props.ctx, server);
const body = ref("");
/** The server's people, so a mention in this message is a name that opens a card, as in the room. */
const people = shallowRef<Map<string, Person>>();
const card = ref<{ containerId: string; anchor: { x: number; y: number; width: number; height: number } }>();
/**
 * Still reading the text, or still walking up to the room — both change this view's height. Said as
 * `data-chat-pending`, which a conversation embedding this as a quote waits for before it shows the
 * message quoting it (`lib/settle.ts`).
 */
const bodyRead = ref(false);
const walked = ref(false);

const avatarUrl = computed(() => {
    const blobId = readAvatars(server.value)[info.value.username];
    return blobId && server.value ? props.ctx.blobs.contentUrl(blobId, server.value.id) : "";
});
const colours = computed(() => avatarColours(info.value.username, info.value.authorName));

/**
 * The text, read again when the message is edited.
 *
 * It was read once on mount, so a quote of a message somebody then corrected went on saying what they
 * had corrected. The container row is reactive and the mirror stamps `editedAt` on it; the rewrite of
 * the text itself comes a moment later, and is announced when its document settles (ADR 0135), which
 * is when {@link bodyChanged} reads it again (`lib/bodies.ts`, the same rules the transcript uses).
 */
let cache = new Map<string, BodyEntry>();
let retry: ReturnType<typeof setTimeout> | undefined;
let failures = 0;

async function readBody(): Promise<void> {
    clearTimeout(retry);
    const container = props.ctx.container.value;
    if (!info.value.hasText) {
        // Nothing to read, and a read would go to the network: the copies hold no document for it.
        body.value = "";
        bodyRead.value = true;
        return;
    }
    const row = { id: container.id, editedAt: info.value.editedAt, createdAt: container.createdAt };
    const wanted = wantedBodies([row], cache, Date.now());
    let failed = false;
    if (wanted.length > 0) {
        let text: string | undefined;
        try {
            text = await props.ctx.containers.content(container.id);
        } catch {
            failed = true;
        }
        cache = recordBodies(
            wanted,
            cache,
            text === undefined ? undefined : new Map([[container.id, text]]),
            Date.now()
        );
        body.value = cache.get(container.id)?.text ?? "";
    }
    bodyRead.value = true;
    failures = failed ? failures + 1 : 0;
    // Only a failed read is asked again on a timer: a write that has not landed yet is announced when
    // it does (ADR 0135), below.
    if (failed && failures <= 5) {
        retry = setTimeout(() => void readBody(), Math.min(30_000, 1000 * 2 ** failures));
    }
}

/** The text again, believed at once, because the platform says the message's document settled. */
async function bodyChanged(): Promise<void> {
    const container = props.ctx.container.value;
    const row = { id: container.id, editedAt: info.value.editedAt, createdAt: container.createdAt };
    try {
        const text = await props.ctx.containers.content(container.id);
        cache = settledBodies([row], cache, new Map([[container.id, text]]), Date.now());
        body.value = cache.get(container.id)?.text ?? "";
    } catch (error) {
        props.ctx.log.debug("could not read a changed message again", { error: String(error) });
    }
}

watch(
    () => info.value.editedAt,
    () => void readBody()
);
const stopChanges = props.ctx.containers.onChanged((event) => {
    if (event.change === "content" && event.containerId === props.ctx.container.value.id) {
        void bodyChanged();
    }
});
onBeforeUnmount(() => {
    clearTimeout(retry);
    stopChanges();
});

/** Nothing here depends on it: a mention nobody could look up is drawn as the handle it was typed as. */
async function loadPeople(owner: Container): Promise<void> {
    try {
        const sections = await props.ctx.containers.children(owner.id, { limit: 20 });
        const folder = sections.items.find((entry) => entry.type === "rocketchat-people");
        if (folder) {
            people.value = await readPeople(props.ctx.containers, folder.id);
        }
    } catch (error) {
        props.ctx.log.debug("could not read the people on a message's server", { error: String(error) });
    }
}

onMounted(async () => {
    readHere.value = readIn();
    void readBody();
    let current: Container | undefined = props.ctx.container.value;
    try {
        for (let step = 0; step < 4 && current?.parentId; step += 1) {
            // `maybeContainer` rather than `get`: a message can be shared on its own (ADR 0112), and
            // then the room above it is not this reader's — an answer, not an error, and `get` made it
            // a 404 in the console under a view that had drawn the message perfectly well.
            current = await maybeContainer(props.ctx.containers, current.parentId);
            if (current?.type === "rocketchat-channel") {
                room.value = current;
            }
            if (current?.type === "rocketchat-server") {
                server.value = current;
                void loadPeople(current);
                return;
            }
        }
    } catch (error) {
        // The message is already drawn; the room and the faces are what a failed walk costs.
        props.ctx.log.debug("could not walk up from a message", { error: String(error) });
    } finally {
        // Again, now that the room is known: a host can attach its element to the page after the
        // embed has been mounted into it, and at mount time there was nothing outside to find.
        readHere.value = readIn();
        walked.value = true;
    }
});
</script>

<template>
    <article
        class="chat-single flex gap-[0.65rem] px-4 py-3"
        data-slot="chat-message"
        :data-chat-pending="!bodyRead || !walked || undefined"
    >
        <div class="flex flex-none basis-9 justify-center pt-[0.3rem]">
            <!-- Initials underneath, photograph over them: see `MessageRow`, where the same square
                 stops a transcript flashing as its faces arrive. -->
            <span
                class="relative flex size-9 items-center justify-center overflow-hidden rounded-[calc(var(--radius)-1px)] bg-muted text-[0.8125rem] font-semibold object-cover"
                :style="{ background: faceBackground(avatarUrl, colours.background), color: colours.foreground }"
            >
                <span aria-hidden="true">{{ initialsOf(info.authorName, info.username) }}</span>
                <img
                    v-if="avatarUrl"
                    class="absolute inset-0 size-full object-cover"
                    :src="avatarUrl"
                    :alt="speakerName(info)"
                    @load="pictureLoaded(avatarUrl)"
                />
            </span>
        </div>
        <div class="min-w-0 flex-1">
            <!--
                `flex-wrap`, and nothing inside it breaks. A quote is often a card a third of a message
                wide, and this line used to be one row that could not wrap as a whole — so each piece
                wrapped *inside itself* instead: the date on one line and "7:35:49 PM" under it, "in" above
                the room's name, with half the card empty to the right. Now a piece that does not fit
                moves down whole, and the stamp is the short one a chat uses (the full one is its tip).
            -->
            <p class="mt-1 flex flex-wrap items-baseline gap-x-[0.4rem]">
                <span class="font-semibold whitespace-nowrap">{{ speakerName(info) }}</span>
                <span v-if="info.username" class="text-[0.75rem] whitespace-nowrap text-muted-foreground"
                    >&#64;{{ info.username }}</span
                >
                <span
                    class="text-[0.75rem] whitespace-nowrap text-muted-foreground tabular-nums"
                    :data-tip="fullLabel(info.at)"
                    >{{ stampLabel(info.at) }}</span
                >
                <!--
                    No top margin, unlike the same button under a transcript row, and that is the
                    whole of a real report: "the profile picture alignment is a bit different in the
                    embed". This line is `items-baseline`, so a taller item in it drags the shared
                    baseline down and takes the speaker's name with it — the name sat 4.6px *below*
                    the top of the face here against 0.8px *above* it in an ordinary row, which is
                    the same face in a different place beside the same words. The button is level
                    with the text it sits in; a margin belongs on a control that is on its own line.
                -->
                <button
                    v-if="roomShown"
                    class="inline-flex cursor-pointer items-center gap-[0.3rem] rounded-md border-0 bg-none px-[0.4rem] py-[0.1rem] text-[0.8125rem] whitespace-nowrap text-primary hover:bg-accent"
                    type="button"
                    :data-tip="`Open ${roomShown.title}`"
                    @click="ctx.ui.open(roomShown!.id)"
                >
                    in {{ roomShown.title }}
                </button>
            </p>
            <!-- A quote inside a quote: there is no transcript here to scroll, so the way to it is
                 the shell's one door. -->
            <MessageBody
                :ctx="ctx"
                :container="ctx.container.value"
                :body="body"
                :has-file="info.hasFile"
                :people="people"
                :blocks="info.blocks"
                :lead="info.lead"
                :pictures="info.pictures"
                @jump="ctx.ui.open($event)"
                @person="card = $event"
            />
            <ul v-if="info.reactions.length > 0" class="mt-[0.3rem] flex list-none flex-wrap gap-[0.3rem] p-0">
                <li v-for="reaction in info.reactions" :key="reaction.emoji">
                    <span
                        class="group/reaction inline-flex cursor-pointer items-center gap-1 rounded-full border border-border bg-background px-[0.4rem] py-[0.05rem] text-[0.75rem]/[1.35rem] not-disabled:hover:border-primary data-[mine]:border-primary data-[mine]:bg-[color-mix(in_oklab,var(--primary)_15%,var(--background))]"
                        :data-tip="reaction.usernames.join(', ')"
                    >
                        <ReactionMark :emoji="reaction.emoji" />
                        <span class="tabular-nums">{{ reaction.usernames.length }}</span>
                    </span>
                </li>
            </ul>
        </div>
        <PersonCard
            v-if="card"
            :ctx="ctx"
            :container-id="card.containerId"
            :anchor="card.anchor"
            @close="card = undefined"
        />
    </article>
</template>
