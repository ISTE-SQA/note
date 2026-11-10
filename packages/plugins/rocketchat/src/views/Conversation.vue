<script setup lang="ts">
import Composer from "../components/Composer.vue";
import { ScrollArea } from "@note/ui/scroll-area";
import { registerNavigator } from "../lib/navigators";
import { knownParts, knownPeople, readPeople, rememberParts, samePeople } from "../lib/people";
import MessageRow from "../components/MessageRow.vue";
import { provideCustomEmoji } from "../lib/custom-emoji";
import DiscussionList from "../components/DiscussionList.vue";
import NewDiscussionDialog from "../components/NewDiscussionDialog.vue";
import ForwardDialog from "../components/ForwardDialog.vue";
import PersonCard from "../components/PersonCard.vue";
import CommandForm from "../components/CommandForm.vue";
import { askedForm, isFor, provideFormHost } from "../lib/forms";
import { readCommands } from "../lib/commands";
import RoomMark from "../components/RoomMark.vue";
import ThreadList from "../components/ThreadList.vue";
import { discussionsOf, oneLine, threadsIn } from "../lib/threads";
import MessageSheet from "../components/MessageSheet.vue";
import {
    continues,
    dayLabel,
    editable,
    readAvatars,
    readEditPolicy,
    readMessage,
    readSelf,
    readSelfId,
    isMine,
    readRoom,
    sameDay,
    speakerName,
    type MessageInfo,
    type SheetReactions
} from "../lib/config";
import { readSiteUrl, readUploadPolicy } from "../lib/config";
import { readSending } from "../lib/draft";
import { pendingEdit } from "../lib/pending-edits";
import {
    deliver,
    discard,
    dropOutgoing,
    finished,
    isOutgoing,
    outgoingGone,
    outgoingIn,
    refreshOutgoing,
    type Outgoing
} from "../lib/outgoing";
import { recordBodies, settledBodies, wantedBodies, type BodyEntry, type BodyRow } from "../lib/bodies";
import {
    absorb,
    DRAWN_STEP,
    drawnFrom,
    extend,
    FIRST_DRAWN,
    PAGE,
    transcriptRows,
    type End,
    type Stored
} from "../lib/window";
import { settle } from "../lib/settle";
import { restartAnimations, revealIn, settles } from "@note/ui/lib/reveal";
import { Button } from "@note/ui/button";
import {
    containerFromDrag,
    isContainerDrag,
    isFileDrag,
    openMenu,
    type AppendEmbedOptions,
    type Mentionable,
    type MenuItem
} from "@note/editor-document";
import { everyChild, maybeContainer, traceOpen } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";
import { copyText as writeToClipboard } from "@note/ui/lib/clipboard";

/**
 * One room: its transcript, its threads and the box you write in (§7.7).
 *
 * The transcript is the channel's messages in order, grouped into runs and broken by day — and it
 * holds only what was said *in the room*. A threaded reply is not in it, because in RocketChat it is
 * not in the channel either: it hangs off the message it answers, and a mirror that flattened the two
 * together would show four people talking past each other.
 *
 * So a message with replies carries a count, and clicking it opens the thread beside the transcript,
 * which is exactly what RocketChat's own client does and for the same reason: the reply belongs to
 * its parent, and the channel carries on underneath.
 *
 * **A room is opened, not loaded.** What is on screen is the last page of it; scrolling up asks for
 * the page above, and when the mirror runs out it asks RocketChat for one more. Adding an account
 * mirrors no messages at all, so the first time a room is opened this is what fetches it.
 *
 * **Nothing is drawn until all of it can be.** Every message's text and every face is in hand before
 * the first paint, which costs a moment on opening and buys a conversation that does not rearrange
 * itself under the reader — the thing a chat client must never do, and the thing this one did.
 */
const props = withDefaults(
    defineProps<{
        ctx: ContainerContext;
        /**
         * The room to show. Absent when this component *is* the room's own view: the shell mounts a
         * container type's component with `ctx` and nothing else, so the room is `ctx.containerId`.
         * The rail passes one because there it is showing a room other than the container it is.
         */
        roomId?: string;
        /** The room's own strip: its name, its topic and "check now". */
        showHeader?: boolean;
        /**
         * Where a back arrow at the head of the strip leads, when there is one: the rail draws the
         * room *instead of* itself in a pane too narrow for both, and the way back to the rooms has
         * to be on screen, where back always is. Absent otherwise, and the strip starts with the name.
         */
        backLabel?: string;
    }>(),
    // Spelled out, and load-bearing: Vue casts an *absent* boolean prop to `false`, so leaving this
    // implicit is how the header went missing everywhere the rail draws a conversation. `roomId` has
    // no default worth writing here — the answer is `ctx.containerId`, which is a prop away.
    { showHeader: true, roomId: undefined }
);

const emit = defineEmits<{
    /**
     * Select this room instead — asked of whoever owns the room list, which is `ChatView`.
     *
     * Only ever emitted where there *is* one: a conversation drawn on its own goes through the shell
     * (`goToRoom`). It exists because a discussion is a room, and the panel that lists discussions is
     * inside the conversation while the thing that chooses rooms is outside it.
     */
    openRoom: [containerId: string];
    /** The back arrow was pressed ({@link backLabel}). */
    back: [];
}>();

interface Entry {
    container: Container;
    info: MessageInfo;
    run: boolean;
    /** The divider above this message, on the first message of each day. */
    day: string;
}

/** How close to an end counts as "at" it, in pixels. A page arrives before the reader lands. */
const NEAR_TOP = 240;

const room = shallowRef<Container>();
const server = shallowRef<Container>();
// The server's custom emoji (`custom-emoji.ts`), for every message, reaction, picker and the composer
// below this view: they come with the server container this view already holds.
provideCustomEmoji(props.ctx, server);
const messages = shallowRef<Stored[]>([]);
/**
 * `containerId → markdown`, kept rather than re-read on every reload — a mirrored message is not a
 * document anybody is typing. Kept *with* what it was read against, so an edit or a create that raced
 * its own text is asked about again (`lib/bodies.ts`).
 */
const bodies = shallowRef(new Map<string, BodyEntry>());
const bodyTexts = computed(() => new Map([...bodies.value].map(([id, entry]) => [id, entry.text])));
/** The last read of the texts failed. Said under the transcript, and retried rather than remembered. */
const bodiesFailed = ref(false);
const loading = ref(true);
const failure = ref("");
const refreshing = ref(false);
/** A page of history is on its way; the reader is told, and a second request is not made. */
const paging = ref(false);
/** Which end that page is being read from, so the reader is told at the right edge. */
const pagingEnd = ref<End>("older");
const reachedStart = ref(false);
/**
 * The room whose **first** read is in flight — the id, not a flag.
 *
 * Adding an account mirrors no messages, so the first opening of a room is a request to RocketChat
 * and takes as long as somebody else's server takes; measured against the dev container with a
 * forty-message channel, seven seconds. For all of them this pane used to say *"Nothing has been
 * said in here yet"*, which is not an empty state but a wrong answer — the room was full, and the
 * reader was told it was empty until it suddenly was not.
 *
 * An id rather than a boolean because the rail draws one room after another through this one
 * component: a fetch for `#backlog` that is still in flight when `#random` is clicked must not
 * describe `#random`, and must not clear a flag `#random` has since set for itself.
 */
const fetchingRoom = ref<string>();
/**
 * Whether the window reaches the room's newest message, and its oldest (ADR 0179).
 *
 * `atNewest` is what decides whether a message arriving over the socket belongs on screen. A reader
 * who has paged back into last year must not have today's chat appended under what they are reading,
 * and a transcript that quietly stopped following the present while still looking live is worse than
 * one that says so — which is what the jump-to-present button below the transcript is for.
 */
const atNewest = ref(true);
const atOldest = ref(false);

/** Which message's thread is open beside the transcript. View state: it survives a pane being split. */
const threadOf = props.ctx.view.ref<string | undefined>(`thread:${props.roomId ?? props.ctx.containerId}`, undefined);

/**
 * Which side panel is up, if either — a **different question** from which thread is open in it.
 *
 * **Threads and discussions are two panels.** They share the column, the width and the edge, and
 * nothing else: a thread hangs off a message and is read beside the transcript it belongs to, a
 * discussion *is* a room and clicking one leaves this conversation. Two buttons, two lists, two
 * search boxes; the only thing they have in common is where they are drawn.
 *
 * The threads panel has a second page — one thread — reached by clicking a row or straight from a
 * message's reply count, and left again by the arrow in the corner. That is why this and `threadOf`
 * are separate: the arrow needs somewhere to go back **to**, so closing the thread has to leave the
 * panel standing while closing the panel takes the thread with it.
 *
 * Keyed by room like `threadOf`, and for the same reason: a panel opened in `#deployments` says
 * nothing about whether one should be open in the direct message you click next.
 */
const panel = props.ctx.view.ref<"threads" | "discussions" | undefined>(
    `panel:${props.roomId ?? props.ctx.containerId}`,
    undefined
);

/** A search box each, because they are two lists and a term typed into one means nothing to the other. */
const threadFilter = props.ctx.view.ref(`threadFilter:${props.roomId ?? props.ctx.containerId}`, "");
const discussionFilter = props.ctx.view.ref(`discussionFilter:${props.roomId ?? props.ctx.containerId}`, "");

/**
 * The other rooms on this server that this view needs to know about: the ones hanging off this one,
 * and — when *this* is a discussion — the one it hangs off.
 *
 * One list rather than two, because both are answered by the same question about the same containers
 * ("which room has this upstream id"), and because which sections have to be read depends on which of
 * the two is being asked. See `loadServerParts`.
 */
const siblings = shallowRef<Container[]>([]);

/** The "new discussion" dialog, and the message it is being started from when it is being started from one. */
const startingDiscussion = ref(false);
const discussionFrom = ref<{ messageId: string; preview: string }>();

/** The message being forwarded (`ForwardDialog`), while the dialog for it is up. */
const forwarding = ref<{ messageId: string; preview: string; author: string }>();

/**
 * How wide the thread panel is — in the view, like the room rail's width, so that it is remembered
 * rather than reset every time a thread is opened.
 *
 * **Not keyed by room.** A reader who has decided threads should be wide has decided it about threads,
 * not about `#deployments`; keying this the way `threadOf` is keyed would make the width something
 * they had to set again in every room they opened one in.
 *
 * The default is wider than the 22rem it replaces: a reply is a conversation and not a footnote, and
 * at the old width a quoted line plus an avatar left about thirty characters of it on screen.
 */
const threadWidth = props.ctx.view.ref("threadWidth", 448);
const threadDragging = ref(false);
/** The whole view's width, so the panel cannot be dragged over the transcript it belongs to. */
const viewWidth = ref(0);

/**
 * Neither column may be squeezed away: the panel keeps a readable measure, the transcript keeps more.
 *
 * Lower than they were, for the same reason `ChatView`'s split threshold is: a conversation is now
 * drawn beside a rail in panes half the width that used to be required, and a pair of floors summing
 * to 700 meant the panel could not be opened in one at all. What is left is the narrowest each column
 * can be and still be the thing it is — a reply that is more than a column of single words, and a
 * transcript that keeps a short message on one line.
 */
const MIN_THREAD = 260;
const MIN_TRANSCRIPT = 300;
const THREAD_STEP = 24;

/** The room this is showing — the one handed down, or the container this view belongs to. */
const roomId = computed(() => props.roomId ?? props.ctx.containerId);

const info = computed(() => (room.value ? readRoom(room.value) : undefined));
const avatars = computed(() => readAvatars(server.value));

/**
 * Who these people *are*, by handle: the person containers the mirror keeps under the server (§7.7).
 *
 * Loaded once per room rather than per message, and used for two things a username alone cannot do —
 * the status dot beside a face, and the profile a click on that face opens. A room whose server has
 * no people folder yet simply has neither, which is what the mirror's first pass looks like.
 */
const people = shallowRef(new Map<string, { containerId: string; status: string; name: string }>());

/** The person card, and where it is pinned. One at a time: a second click moves this one. */
const card = ref<{ containerId: string; anchor: { x: number; y: number; width: number; height: number } }>();

/**
 * The two things this conversation needs from the **server** above it: who the people are, and the
 * rooms either side of this one in the tree.
 *
 * One walk for both, because both are sections of the same server and the listing that finds one
 * finds the other. Neither is worth failing a conversation for — a face without a status dot is the
 * same face, and a panel that lists threads and no discussions is still a panel — so this swallows
 * what it cannot read and leaves both empty.
 *
 * **How many sections it reads depends on what is being asked.** A discussion hanging off this room
 * is in the Discussions section by construction, so an ordinary room costs one listing. A room that
 * *is* a discussion also needs the room it hangs off, and that one can be in any of the three — so
 * there, and only there, all of them are read.
 */
async function loadServerParts(owner: Container | undefined): Promise<void> {
    if (!owner) {
        people.value = new Map();
        siblings.value = [];
        return;
    }
    try {
        const sections = await props.ctx.containers.children(owner.id, { limit: 20 });
        const folder = sections.items.find((entry) => entry.type === "rocketchat-people");
        const groups = sections.items.filter((entry) => entry.type === "rocketchat-group");
        const isDiscussion = Boolean(info.value?.parentRoomId);
        const wanted = isDiscussion
            ? groups
            : // The mirror makes a section the first time a room needs it, so a server with no
              // discussions in it has no Discussions folder — which is "none", not a failure.
              groups.filter(
                  (entry) => ((entry.config as Record<string, unknown> | null)?.group ?? "") === "discussions"
              );

        // Every page of each, not the first: a room past it had no discussions and no way up, and a
        // person past it had no status dot and no card.
        const pages = await Promise.all(wanted.map((section) => everyChild(props.ctx.containers, section.id)));
        siblings.value = pages.flat().filter((entry) => entry.type === "rocketchat-channel");

        peopleFolder.value = folder?.id ?? "";
        rememberParts(owner.id, isDiscussion, { peopleFolder: peopleFolder.value, siblings: siblings.value });
        await loadPeople();
    } catch {
        // A face without a dot is the same face. Nothing here is worth failing a conversation for.
        people.value = new Map();
        siblings.value = [];
    }
}

/**
 * The server's people folder, once `loadServerParts` has found it — so a status moving in it redraws
 * the dots in this conversation. The rail beside it always listened for that and this did not, so a
 * person going offline showed in the room list and stayed green in the open room.
 */
const peopleFolder = ref("");

async function loadPeople(): Promise<void> {
    const folderId = peopleFolder.value;
    if (!folderId) {
        people.value = new Map();
        return;
    }
    try {
        const found = await readPeople(props.ctx.containers, folderId);
        // The same answer is not a change: replacing the map redraws every message in the window.
        if (peopleFolder.value === folderId && !samePeople(people.value, found)) {
            people.value = found;
        }
    } catch {
        // A face without a dot is the same face.
    }
}

/**
 * The people and the rooms beside this one as they were last read on this server, so the first drawing
 * of the transcript already has its dots and its header; `loadServerParts` reads them again behind it.
 * Only for a conversation that has none yet — a reload of this one already has the fresher answer.
 */
function seedServerParts(owner: Container | undefined, container: Container): void {
    if (!owner || peopleFolder.value) {
        return;
    }
    const known = knownParts(owner.id, Boolean(readRoom(container).parentRoomId));
    if (!known) {
        return;
    }
    siblings.value = known.siblings;
    peopleFolder.value = known.peopleFolder;
    people.value = knownPeople(known.peopleFolder) ?? people.value;
}

/** A burst of status changes — a pass refreshing everybody — is one re-read of the people. */
let peopleSoon: ReturnType<typeof setTimeout> | undefined;
function peopleChanged(): void {
    clearTimeout(peopleSoon);
    peopleSoon = setTimeout(() => void loadPeople(), 250);
}
props.ctx.onDispose(() => clearTimeout(peopleSoon));
/** Whose messages are mine — the handle the mirror resolved from the session (`readSelf`). */
const self = computed(() => readSelf(server.value));
/** The same account by the id a rename does not change (`isMine`). */
const selfId = computed(() => readSelfId(server.value));

/**
 * Who `@` offers in the box: the people who spoke here, the last to speak first, then everybody else
 * in the server's people folder by name. Never this account — RocketChat offers nobody themselves.
 */
function mentionable(): Mentionable[] {
    const offered: Mentionable[] = [];
    for (let index = messages.value.length - 1; index >= 0; index -= 1) {
        const { username, authorName } = messages.value[index]!.info;
        if (username) {
            offered.push({ username, name: people.value.get(username)?.name || authorName });
        }
    }
    const everybody = [...people.value]
        .map(([username, person]) => ({ username, name: person.name }))
        .sort((left, right) =>
            (left.name || left.username).localeCompare(right.name || right.username, undefined, { sensitivity: "base" })
        );
    // RocketChat's two words for the room itself, last — they notify everybody, so they are never the
    // first thing a stray Enter takes. Not in a direct message, where there is nobody else to reach.
    const room: Mentionable[] =
        info.value?.kind === "d"
            ? []
            : [
                  { username: "here", name: "Everybody here who is online" },
                  { username: "all", name: "Everybody in this room" }
              ];
    // `matchMentions` keeps the first of each, so a speaker stays where speaking put them.
    return [...offered, ...everybody, ...room].filter((person) => person.username !== self.value);
}

/**
 * Messages sent from here that are not messages yet (ADR 0025), drawn under the transcript as what was
 * written — and the upstream ids they have already become, whose mirrored copies are left out until the
 * service has turned the draft into one of them. Otherwise the translation RocketChat was sent (a table
 * as a picture) would flash up beside the row that says what was written.
 */
/** Upstream ids of the messages in the window that carry what was written in Note — handed over. */
const adopted = computed(
    () =>
        new Set(
            messages.value
                .filter((row) => typeof (row.container.config as Record<string, unknown> | null)?.written === "string")
                .map((row) => row.info.messageId)
        )
);
/** Never a draft that has already become its message, whatever brought it back (`finished`). */
const outgoing = computed(() => outgoingIn(roomId.value).filter((entry) => !finished(entry, adopted.value)));
// And let go of, so a draft that has been handed over is not held, or adopted again, by this window.
watch(
    () => outgoingIn(roomId.value).filter((entry) => finished(entry, adopted.value)),
    (done) => {
        for (const entry of done) {
            outgoingGone(entry.draft.id);
            dropOutgoing(roomId.value, entry.draft.id);
        }
    }
);
const becoming = computed(() => new Set(outgoing.value.flatMap((entry) => entry.sending.messageIds ?? [])));
const outgoingHere = computed(() => outgoing.value.filter((entry) => !entry.threadId));

/**
 * Which pending row each sent message was on screen as: upstream id → draft id.
 *
 * What lets the row that said "Sending…" **become** the message instead of being replaced by it. The
 * adopted message is drawn under the draft's key, so Vue keeps the component — the table in it stays
 * mounted, and the row is not hidden again while it settles (ADR 0179), which is what made a sent
 * message vanish and redraw itself as it arrived. Recorded the moment the service names the ids, which
 * is before the draft is gone; kept for the life of the view, because a key that changed back would
 * remount the row on its next reaction.
 */
const sentAs = new Map<string, string>();
/** Drafts that have been drawn as pending rows in this view. */
const drawnDrafts = new Set<string>();
watch(
    outgoing,
    (entries) => {
        for (const entry of entries) {
            drawnDrafts.add(entry.draft.id);
            const first = entry.sending.messageIds?.[0];
            if (first) {
                sentAs.set(first, entry.draft.id);
            }
        }
    },
    { immediate: true, flush: "sync" }
);

/** A row as the template draws it: a message, or a sent draft (`sent`), under a key that survives the one becoming the other. */
interface Drawn extends Entry {
    key: string;
    sent?: Outgoing;
}

/** Messages and the sent drafts after them as **one** list, so a draft's row and its message share a key and a place. */
function withOutgoing(messageRows: { container: Container; info: MessageInfo }[], sent: Outgoing[]): Drawn[] {
    const rows = [
        ...messageRows.map((entry) => ({
            key: sentAs.get(entry.info.messageId) ?? entry.container.id,
            container: entry.container,
            info: entry.info
        })),
        // Grouped and dated like the messages, so the row does not grow a name or lose one as it arrives.
        ...sent.map((entry) => ({
            key: entry.draft.id,
            container: entry.draft,
            info: outgoingInfo(entry),
            sent: entry
        }))
    ];
    return rows.map((row, index) => ({
        ...row,
        run: continues(rows[index - 1]?.info, row.info),
        day: index === 0 || !sameDay(rows[index - 1]!.info.at, row.info.at) ? dayLabel(row.info.at) : ""
    }));
}

/**
 * This account's display name, as the last thing it said here carries it — so a row on its way is
 * signed the way the message it becomes will be, and does not change its name when it arrives.
 */
const selfName = computed(() => {
    for (let index = messages.value.length - 1; index >= 0; index -= 1) {
        const info = messages.value[index]!.info;
        if (isMine(info, self.value, selfId.value) && info.authorName) {
            return info.authorName;
        }
    }
    return "";
});

/** A sent draft as a transcript row: this account, at the moment Send was pressed. */
function outgoingInfo(entry: Outgoing): MessageInfo {
    return {
        messageId: "",
        at: entry.sending.at,
        authorId: "",
        authorName: selfName.value,
        username: self.value,
        hasFile: false,
        // Its words are the draft's, which is always read.
        hasText: true,
        threadId: entry.threadId,
        replyCount: 0,
        reactions: [],
        editedAt: "",
        viaSearch: false,
        blocks: [],
        pictures: [],
        lead: ""
    };
}

/**
 * What the row says about where the message is — read off the draft, which the service writes as it
 * goes (`service/courier.ts`). `waiting` is a failure that passes: the service tries again on its own.
 *
 * **Sent the moment RocketChat names the message**, which the service writes onto the draft before it
 * reads the room back and files the message. That filing is seconds on a busy server, and a row that
 * went on saying "Sending…" through it contradicted RocketChat's own client, which already showed the
 * message delivered.
 */
function outgoingState(entry: Outgoing): {
    state: "sending" | "queued" | "waiting" | "sent" | "failed";
    error?: string;
} {
    if ((entry.sending.messageIds?.length ?? 0) > 0) {
        return { state: "sent" };
    }
    if (entry.sending.state === "sending" && entry.sending.retryAt && entry.sending.error) {
        return { state: "waiting", error: entry.sending.error };
    }
    return { state: entry.sending.state, ...(entry.sending.error ? { error: entry.sending.error } : {}) };
}

function retryOutgoing(entry: Outgoing): void {
    void deliver(
        props.ctx,
        { roomId: roomId.value, threadId: entry.threadId, siteUrl: siteUrl.value, policy: uploads.value },
        entry
    );
}

/** "Edit": the unsent message goes back into the box it was written in. */
function editOutgoing(entry: Outgoing): void {
    void (entry.threadId ? threadComposer.value : composer.value)?.take(entry.draft.id);
}

/** "Delete": the unsent message is thrown away. */
function discardOutgoing(entry: Outgoing): void {
    void discard(props.ctx, roomId.value, entry);
}

/*
 * A send that failed because the network went is tried again when it comes back. Only those: a
 * refusal (a file the server will not take, a room that is gone) would be refused again, and trying it
 * on every reconnect would be a loop with a message in it.
 */
watch(
    () => props.ctx.core.reachability.value,
    (reach) => {
        if (reach !== "online") {
            return;
        }
        for (const entry of outgoing.value) {
            if (entry.sending.state === "failed" && entry.sending.offline) {
                retryOutgoing(entry);
            }
        }
    }
);

/** Everything in the window that belongs in the transcript — see `lib/window.ts` for what does not. */
const channel = computed(() => transcriptRows(messages.value).filter((row) => !becoming.value.has(row.info.messageId)));

/**
 * **The oldest message drawn** — `undefined` when every message in the window is.
 *
 * A room opens on its newest messages rather than its whole first page ({@link drawFirstScreen}), and
 * the rest of the page is drawn above them straight afterwards ({@link drawTheRest}), a few at a time.
 * Measured at phone speed, drawing the fifty rows of a page was most of what opening a room cost:
 * each is a component, its markdown and its share of the layout, and the reader could see fifteen.
 *
 * The window is unchanged by this — it is still the page that was read, and everything that reads
 * `messages` sees all of it. Only the drawing lags.
 */
const topDrawn = shallowRef<string>();
/** Where in {@link channel} drawing starts. A top that has left the window means all of it is drawn. */
const drawnStart = computed(() => {
    const top = topDrawn.value;
    const at = top === undefined ? 0 : channel.value.findIndex((row) => row.container.id === top);
    return Math.max(at, 0);
});

/** Whether anything above what is drawn can still be reached — in memory or by paging. */
const hasOlder = computed(() => !atOldest.value || drawnStart.value > 0);
/** Whether the reader has paged away from the present, and can be taken back to it. */
const hasNewer = computed(() => !atNewest.value);

/**
 * The messages drawn, as the template's rows.
 *
 * Grouped and dated against the **whole** window before it is cut, so the oldest row drawn already
 * knows whether the message above it — not drawn yet — shares its author and its day. Cut first, it
 * would carry a name and a date until the rows above arrived, and then lose them.
 */
const transcript = computed<Entry[]>(() => {
    const rows = channel.value;
    return rows
        .map((entry, index) => ({
            container: entry.container,
            info: entry.info,
            run: continues(rows[index - 1]?.info, entry.info),
            day: index === 0 || !sameDay(rows[index - 1]!.info.at, entry.info.at) ? dayLabel(entry.info.at) : ""
        }))
        .slice(drawnStart.value);
});

/** The transcript as drawn: its messages, then what was sent from here and is not a message yet. */
const drawn = computed(() => withOutgoing(channel.value, outgoingHere.value).slice(drawnStart.value));

/**
 * Waiting on RocketChat with **nothing yet to show for it** — the state this pane has to say out loud.
 *
 * Two ways in, and they run into each other: the first read of a room nothing has been mirrored for,
 * and a page of history asked for by `fillTheView` because what came back does not fill the pane.
 * Both are a request over somebody else's network, both leave the transcript empty while they are
 * out, and neither of them is "nothing has been said in here".
 *
 * Empty is the condition, not merely the symptom. The first fetch keeps running after the first
 * messages land — the mirror writes them as they arrive and the change wakes this view — and from
 * that moment the honest line about the rest of it is the one the top of the transcript already has,
 * "Loading earlier messages…". Which is what it is.
 */
const fetching = computed(() => transcript.value.length === 0 && (fetchingRoom.value === roomId.value || paging.value));

/**
 * **Messages drawn but not yet shown**, because their height is not known yet (ADR 0179).
 *
 * A row is not its final size when it is rendered: its files are listed a request later, a picture
 * decodes, an embed mounts a plugin two async hops away. Shown straight away, every page of history
 * rearranged itself for a second after it arrived — "a lot of after-load scrolling". So a row that
 * enters the transcript is rendered `invisible` — taking its real space, so that sticking to the
 * bottom and holding the reader's place both work on true heights — and is shown once
 * `lib/settle.ts` says it has stopped changing, or after a bounded wait when something never
 * finishes.
 *
 * Keyed by container id, and only for rows that were **not** in the transcript a moment ago: an edit
 * or a reaction replaces a row in place, and a message already on screen must not blink.
 */
const settling = shallowRef(new Set<string>());
/** Every batch still being waited on, so a page can wait for its own rows before it lets go. */
const batches = new Set<Promise<void>>();
/** Nothing in the transcript is shown yet: what opening a room looks like until its first page settles. */
const unshown = computed(
    () => transcript.value.length > 0 && transcript.value.every((entry) => settling.value.has(entry.container.id))
);

/**
 * **One "Loading…", and only for a wait somebody would notice.**
 *
 * Opening a room is two waits back to back — the page being read (`loading`), then its rows drawn
 * but hidden while they settle (`unshown`) — and each used to say so in its own way: a line of text
 * in the transcript, then a pill over it. A room that opened in 300 ms flashed both, one after the
 * other, in two different places. Now the two are one wait, said once, in the pill; and said only
 * once it has lasted {@link WAIT_SHOWN_AFTER}, because a room read from this machine's copy is on
 * screen before the word would be legible.
 *
 * Half a second rather than the 300 ms it was: measured on a phone-speed CPU, a room read from the
 * copy is drawn in 300–450 ms, so at 300 the pill came up for a tenth of a second on most opens —
 * a flicker, which reads as something going wrong. A room that really is waiting (its first page
 * coming from RocketChat) takes seconds and still says so.
 */
const WAIT_SHOWN_AFTER = 500;
const waiting = computed(() => loading.value || unshown.value);
const waitShown = ref(false);
let waitTimer: ReturnType<typeof setTimeout> | undefined;
watch(
    waiting,
    (now) => {
        clearTimeout(waitTimer);
        if (!now) {
            waitShown.value = false;
            return;
        }
        waitTimer = setTimeout(() => (waitShown.value = true), WAIT_SHOWN_AFTER);
    },
    { immediate: true }
);
onBeforeUnmount(() => clearTimeout(waitTimer));

watch(
    () => transcript.value.map((entry) => entry.container.id),
    (ids, previous) => {
        const before = new Set(previous ?? []);
        // A sent message taking over its pending row (see `sentAs`) is already on screen at its height.
        const arriving = ids.filter((id) => !before.has(id) && !wasPending(id));
        // Rows that left the window are not waited for any more.
        const present = new Set(ids);
        const kept = [...settling.value].filter((id) => present.has(id));
        if (arriving.length === 0 && kept.length === settling.value.size) {
            return;
        }
        settling.value = new Set([...kept, ...arriving]);
        if (arriving.length === 0) {
            return;
        }
        if (opening) {
            opening.push(...arriving);
            return;
        }
        showWhenSettled(arriving);
    },
    // Before the render, so a new row's first paint is already the hidden one.
    { flush: "pre" }
);

/**
 * **The rows of a room's first screen, while it is being drawn** ({@link drawFirstScreen}).
 *
 * That screen is drawn in steps — the newest few messages, then more until the pane is full — and it
 * is shown as **one** batch once it is. Each step shown as it settled would reveal the bottom of the
 * screen while the rows above were still hidden, or the reverse, for a frame or two: the first thing
 * the reader sees of a room would be half of it.
 */
let opening: string[] | undefined;

/** Hidden rows, shown together once `lib/settle.ts` says they have stopped changing. */
function showWhenSettled(ids: string[]): void {
    const room = roomId.value;
    const batch = (async () => {
        await nextTick();
        await settle(() => ids.map((id) => messageRow(id)).filter((row): row is HTMLElement => row !== undefined), {
            cancelled: () => roomId.value !== room
        });
    })();
    batches.add(batch);
    void batch.finally(() => {
        batches.delete(batch);
        if (roomId.value !== room) {
            return;
        }
        traceOpen("rc: rows shown", ids.length);
        const next = new Set(settling.value);
        for (const id of ids) {
            next.delete(id);
        }
        settling.value = next;
    });
}

/** Whether this message is drawn in the place of a draft that was already on screen. */
function wasPending(containerId: string): boolean {
    const entry = messages.value.find((row) => row.container.id === containerId);
    const draftId = entry ? sentAs.get(entry.info.messageId) : undefined;
    return draftId !== undefined && drawnDrafts.has(draftId);
}

/** Resolves when every row waiting to be shown *now* has been; rows arriving meanwhile are not waited for. */
async function whenSettled(): Promise<void> {
    await Promise.all([...batches]);
}

const threadParent = computed(() => messages.value.find((entry) => entry.container.id === threadOf.value));

/** The panel's front page: every thread in what has been mirrored, newest activity first. */
const threads = computed(() => threadsIn(messages.value, bodyTexts.value));

/** And the rooms hanging off this one, matched by the upstream id RocketChat calls `prid`. */
const discussionRows = computed(() => discussionsOf(siblings.value, info.value?.channelId ?? ""));

/**
 * The room this one hangs off, when this one is a discussion.
 *
 * Matched on the **upstream** id, because `parentRoomId` is RocketChat's `prid` and names a room on
 * the server rather than a container here. Undefined is an ordinary answer and not a failure: the
 * parent may be a room this account has left, or one the mirror has not listed yet, and the header
 * then draws the mark it always drew instead of a button that goes nowhere.
 */
const parentRoom = computed(() => {
    const upstream = info.value?.parentRoomId;
    return upstream ? siblings.value.find((entry) => readRoom(entry).channelId === upstream) : undefined;
});

/**
 * Whether a discussion may be started here.
 *
 * Two rules, and only the first is ours: RocketChat refuses a discussion under a discussion, and a
 * reader with `view` on somebody else's account may not write to their chat server. A button that is
 * there and fails is worse than one that is not there, so neither is left to the failure.
 */
const canDiscuss = computed(
    () => props.ctx.permission.value !== "view" && !info.value?.parentRoomId && Boolean(info.value?.channelId)
);

/**
 * Whether the **discussions** button is there at all.
 *
 * A room that may have one, or already has some. Inside a discussion RocketChat allows neither, so
 * there is nothing to open and nothing to make, and the button is not drawn.
 */
const showsDiscussions = computed(() => canDiscuss.value || discussionRows.value.length > 0);

/** The panel is up when one has been opened, or when a thread has been opened straight from a message. */
const panelShowing = computed(() => panel.value !== undefined || Boolean(threadParent.value));

/** Which of the two is showing — a thread being the second page of the threads one. */
const showing = computed<"threads" | "discussions">(() =>
    threadParent.value ? "threads" : (panel.value ?? "threads")
);

/**
 * The buttons in the strip: pressing the one that is open closes it, and pressing the other swaps.
 *
 * Swapping rather than stacking, because there is one column: two panels open at once would be two
 * panels each half the width of a readable one, in a pane that is often half a screen already.
 */
function togglePanel(which: "threads" | "discussions"): void {
    if (panelShowing.value && showing.value === which) {
        closePanel();
        return;
    }
    threadOf.value = undefined;
    panel.value = which;
}

/** The arrow in the corner: out of the thread, back to the list it was found in. */
function backToList(): void {
    panel.value = "threads";
    threadOf.value = undefined;
}

/** The cross: the whole panel, thread and all. */
function closePanel(): void {
    threadOf.value = undefined;
    panel.value = undefined;
}

/**
 * Going to a discussion, which is a **room** and therefore a change of room rather than a change of
 * panel.
 *
 * Two answers, because there are two places this component is drawn. Inside the rail (`roomId` is
 * passed) the room list is above us and owns the selection, so the ask goes up: the same click that
 * would have selected the room in the rail. On its own — a room in a tab of its own — there is no
 * rail, and `ui.open` is the shell's one door. Deliberately **not** `exact` there: the server
 * captures it (ADR 0028), so the room arrives inside the client with the rail beside it, which is
 * where a discussion is worth being.
 */
function goToRoom(container: Container): void {
    if (props.roomId !== undefined) {
        emit("openRoom", container.id);
        return;
    }
    props.ctx.ui.open(container.id);
}

/** A thread is its parent and everything whose `threadId` names it, oldest first. */
const threadReplies = computed<Entry[]>(() => {
    const parentId = threadParent.value?.info.messageId;
    if (!parentId) {
        return [];
    }
    const rows = messages.value.filter(
        (entry) => entry.info.threadId === parentId && !becoming.value.has(entry.info.messageId)
    );
    return rows.map((entry, index) => ({
        container: entry.container,
        info: entry.info,
        run: continues(rows[index - 1]?.info, entry.info),
        // Broken by day, exactly as the transcript is. A thread used to carry one hardcoded "Replies"
        // rule instead, which told the reader something they could already see — the replies are the
        // messages below the one that started them — while withholding the thing a thread needs to say
        // more than the channel does: *when*. A thread is often answered days after it was opened, and
        // the first reply's day is the one that is genuinely surprising.
        day: index === 0 || !sameDay(rows[index - 1]!.info.at, entry.info.at) ? dayLabel(entry.info.at) : ""
    }));
});

/** The thread as drawn, with what was sent into it from here — see {@link drawn}. */
const drawnThread = computed(() =>
    withOutgoing(
        threadReplies.value,
        outgoing.value.filter((sent) => sent.threadId && sent.threadId === threadParent.value?.info.messageId)
    )
);

function bodyOf(container: Container): string {
    // Said by the mirror, and final: an edit that took every word out leaves no text to draw, whatever
    // an earlier read of it found.
    if (!readMessage(container).hasText) {
        return "";
    }
    return bodies.value.get(container.id)?.text ?? "";
}

/**
 * A message as the row draws it: the mirror's words and stamp, or a correction saved from here that
 * the mirror has not caught up with yet (`pending-edits.ts`) — its words, and "edited" from the moment
 * it was saved rather than from when RocketChat's stamp is read back.
 *
 * The same object as before when nothing is pending, so a row with no correction on it is handed
 * exactly what it was and does not redraw for this.
 */
function shownInfo(entry: { container: Container; info: MessageInfo }): MessageInfo {
    const intent = pendingEdit(entry.container.id, bodyOf(entry.container), entry.info.editedAt);
    return intent ? { ...entry.info, hasText: true, editedAt: entry.info.editedAt || intent.at } : entry.info;
}

function shownBody(entry: { container: Container; info: MessageInfo }): string {
    const body = bodyOf(entry.container);
    return pendingEdit(entry.container.id, body, entry.info.editedAt)?.text ?? body;
}

/**
 * The thread panel's edge, which is also the handle that moves it — `ChatView`'s rail splitter, mirrored.
 *
 * Mirrored in the arithmetic as well as in the look: this panel is on the *right*, so a pointer moving
 * left makes it wider, which is why the delta is subtracted where the rail's is added.
 */
function clampThread(px: number): number {
    const available = viewWidth.value || px + MIN_TRANSCRIPT;
    return Math.max(MIN_THREAD, Math.min(px, available - MIN_TRANSCRIPT));
}

/**
 * The width the panel is actually drawn at, which is not always the width the reader left it at.
 *
 * `threadWidth` is remembered across every room and every pane, so a panel widened on a monitor is
 * still 600px wide when the same view is a narrow column — and a `flexBasis` of 600 in a 400px view
 * is a panel with no transcript beside it. Clamping at render as well as on drag keeps the transcript
 * its minimum without forgetting the width: widen the view and the panel returns to where it was left.
 */
const threadPx = computed(() => clampThread(threadWidth.value));

/**
 * **Too narrow for two columns, the panel is the whole area.** Below both floors together the clamp
 * above could only squeeze one of them, and either way neither was readable — a phone drew the
 * transcript as a column of single words beside a thread in the other half. So the panel is drawn over
 * the transcript instead, the way the room is drawn over the rail in a pane too narrow to split
 * (`ChatView`), and its close and back arrow are the way back. Over rather than instead of: the
 * transcript underneath keeps its scroll position and its measurements for when the panel goes.
 */
const panelCovers = computed(() => viewWidth.value > 0 && viewWidth.value < MIN_THREAD + MIN_TRANSCRIPT);

function startThreadResize(event: PointerEvent): void {
    const handle = event.currentTarget as HTMLElement;
    const startX = event.clientX;
    // The width on screen rather than the remembered one, so a clamped panel does not jump on the
    // first pixel of the drag.
    const startWidth = threadPx.value;
    handle.setPointerCapture(event.pointerId);
    threadDragging.value = true;

    const move = (moved: PointerEvent): void => {
        threadWidth.value = clampThread(startWidth - (moved.clientX - startX));
    };
    const stop = (): void => {
        threadDragging.value = false;
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", stop);
        handle.removeEventListener("pointercancel", stop);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
    event.preventDefault();
}

/** The keyboard half of the same control: a separator nobody can reach with a key is not a control. */
function nudgeThread(by: number): void {
    threadWidth.value = clampThread(threadPx.value + by);
}

/**
 * The last thing this account said that the server would still take a correction to — what ↑ in an
 * empty box picks up.
 *
 * Decided here because this is what holds the three facts it takes: the transcript, this account's
 * handle, and the server's own editing policy, which is mirrored onto the server container because
 * the browser cannot ask a host it is not allowed to talk to (`config.ts`).
 *
 * **`Date.now()` is read when the composer asks, not here.** A computed that read the clock would be
 * a computed that never re-ran as the clock moved, so a message would stay "correctable" for as long
 * as the tab was open — the one thing a *time* limit must not do. The offer is therefore a function
 * of the transcript, evaluated freshly on every keystroke of ↑ by way of `correctable()` below.
 */
const policy = computed(() => readEditPolicy(server.value));

function lastCorrectable(rows: readonly Pick<Entry, "container" | "info">[]): { containerId: string } | undefined {
    const now = Date.now();
    for (let index = rows.length - 1; index >= 0; index -= 1) {
        const entry = rows[index]!;
        if (!editable(entry.info, policy.value, self.value, now, selfId.value)) {
            // Only the newest of mine is offered — ↑↑ walking back through a conversation is a
            // different gesture, and one whose ↓ half has to exist too. The scan continues past
            // somebody else's messages and stops at the first of mine that is out of the window.
            if (isMine(entry.info, self.value, selfId.value)) {
                return undefined;
            }
            continue;
        }
        // The id only. The *text* is fetched by the composer when it takes the offer, because the
        // transcript's copy is a cache filled when the message came into view — and a message sent a
        // second ago may not have been readable when that ran, which is exactly the message ↑ is for.
        // A correction built on a cached blank rewrites somebody's sentence to nothing.
        return { containerId: entry.container.id };
    }
    return undefined;
}

/**
 * Handed to the composer as a **function** rather than as a value, which is the whole point of the
 * paragraph above: a value would be computed at some earlier moment and the window would have been
 * open then. Asked at the keystroke, it answers about now.
 */
const correctable = (): { containerId: string } | undefined => lastCorrectable(channel.value);

/**
 * The thread panel's box has its own ↑: the last thing said **in the thread**, the message that
 * started it included — a reply is corrected where it was written. It had none, so ↑ in a thread
 * did nothing while the same key in the room below it worked.
 */
const threadCorrectable = (): { containerId: string } | undefined =>
    threadParent.value ? lastCorrectable([threadParent.value, ...threadReplies.value]) : undefined;

/**
 * The message the box below is rewriting, while it is rewriting one — told to us by the composer.
 *
 * It is lit up in the transcript, because "which message" is a question the words above the box
 * cannot answer without repeating them, and because a rewrite aimed at the wrong line is the failure
 * this feature has: ↑ picks the last thing *you* said, which in a busy room is several lines up.
 */
const correctingId = ref<string>();

/**
 * A coarse clock, so that "still editable" stops being true **on the screen** and not only in the
 * answer given at the keystroke.
 *
 * The pencil on a message's hover bar is drawn from the same `editable()` as everything else, and a
 * computed that read `Date.now()` would never re-run — a message would keep offering its pencil for
 * as long as the tab stayed open, which is precisely what a *time* limit must not do. Fifteen seconds
 * is finer than any window a server configures and coarse enough to cost nothing; the menu and the
 * click itself still read the real clock, so the offer is never more generous than the truth by more
 * than that.
 */
const now = ref(Date.now());

/**
 * How tall a message box may grow before it scrolls: **half this conversation**.
 *
 * The editor's default ceiling is 12rem, which suits a reply box under a mail and is a slot here — a
 * pasted log or a table in a chat message scrolled inside five lines with an empty transcript above
 * it. Half the view rather than of the window, for the reason `viewWidth` is the view's: a
 * conversation is as often half a screen as all of it. The composer's own padding and border (about a
 * rem and a half) come out of the half, so the whole box stops at the middle. Both composers inherit
 * it, the thread's included; until the view is measured the editor's default stands.
 */
const viewHeight = ref(0);
const composerCeiling = computed(() =>
    viewHeight.value > 0 ? { "--note-composer-max": `calc(${Math.round(viewHeight.value / 2)}px - 1.5rem)` } : {}
);

onMounted(() => {
    const ticking = setInterval(() => (now.value = Date.now()), 15_000);
    props.ctx.onDispose(() => clearInterval(ticking));

    // This view's own width, not the window's, for the same reason the rail measures the pane: a
    // conversation is as often half a screen as all of it, and the thread panel's limit is the space
    // it is actually sharing.
    const element = view.value;
    if (!element) {
        return;
    }
    const measured = element.getBoundingClientRect();
    viewWidth.value = measured.width;
    viewHeight.value = measured.height;
    const observer = new ResizeObserver((entries) => {
        viewWidth.value = entries[0]?.contentRect.width ?? viewWidth.value;
        viewHeight.value = entries[0]?.contentRect.height ?? viewHeight.value;
    });
    observer.observe(element);
    props.ctx.onDispose(() => observer.disconnect());
});

/** Whether this message's pencil should be there at all. */
function canEdit(entry: Entry): boolean {
    return (
        props.ctx.permission.value !== "view" && editable(entry.info, policy.value, self.value, now.value, selfId.value)
    );
}

/** The address the chat server calls itself by — what a quote has to be written against. */
const siteUrl = computed(() => readSiteUrl(server.value));
/** What this server will take as an attachment, so a composer negotiates an export it can upload. */
const uploads = computed(() => readUploadPolicy(server.value));
/** The slash commands this server runs (ADR 0231), so a composer knows `/poll` is not a message. */
const commands = computed(() => readCommands((server.value?.config as Record<string, unknown> | null) ?? {}));

/**
 * The app form showing over this room, if any (ADR 0231). Asked for by the composer and by a button in
 * a message (`forms.ts`); held by a draft, so closing it here loses nothing.
 */
const formDraftId = ref("");
const formOpen = ref(false);
const formHost = provideFormHost();
watch(askedForm, (asked) => {
    if (isFor(asked, formHost, roomId.value)) {
        formDraftId.value = asked.draftId;
        formOpen.value = true;
    }
});

/**
 * Quoting: the message goes into the box below as an **embed of itself**.
 *
 * Which is all a quote is here, and what makes it more than a screenshot of one — the card in the
 * message being written is the real container, so it opens, it has a backlink, and it survives being
 * dragged into a page. On the way out it becomes the link RocketChat expects (`quote.ts`), and a
 * quote arriving from RocketChat becomes exactly this embed on the way in.
 */
async function quote(container: Container, where: "room" | "thread"): Promise<void> {
    const box = where === "thread" ? threadComposer.value : composer.value;
    // Not asked whether it closes a ring: a message cannot reach the unsent draft it is quoted into,
    // and asking made the quote wait on the network (`AppendEmbedOptions.cannotCloseRing`).
    await box?.accept(container.id, "embed", { cannotCloseRing: true });
}

/** The message a jump has just landed on, lit for a moment so the eye can find it. */
const landedOn = ref("");
let landingLight: ReturnType<typeof setTimeout> | undefined;

/** The row for a message, wherever it is drawn — the transcript, or the thread panel beside it. */
function rowFor(containerId: string): HTMLElement | undefined {
    return view.value?.querySelector<HTMLElement>(`[data-container-id="${CSS.escape(containerId)}"]`) ?? undefined;
}

/**
 * The scroller a row is actually in.
 *
 * Asked of the row rather than decided in advance, because there are two of them: the transcript and
 * the thread panel are separate `ScrollArea`s, and a threaded reply is only ever in the second. The
 * alternative is for every caller to work out which case it is in, and the caller that got that wrong
 * is the reason threads did not open from a search at all.
 */
function scrollerFor(row: HTMLElement): HTMLElement | undefined {
    return row.closest<HTMLElement>("[data-slot=scroll-area-viewport]") ?? undefined;
}

/**
 * Lighting the message somebody was sent to — **re-lighting it, if it is already lit**.
 *
 * The mark is a CSS animation on an attribute this component binds, so writing the same id again
 * changes nothing in the DOM and nothing animates: clicking the same quote, or the same search
 * result, twice in a row looked like the second click had been swallowed. `restartAnimations` rewinds
 * it instead, mid-fade and as often as anybody cares to click.
 *
 * The timer is reset at the same time, so the second mark lasts as long as the first did rather than
 * inheriting what was left of it.
 */
async function land(containerId: string): Promise<void> {
    landedOn.value = containerId;
    clearTimeout(landingLight);
    // The row may not carry the attribute yet — this is the first landing on it — so the binding has
    // to be flushed before there is an animation to rewind.
    await nextTick();
    const row = rowFor(containerId);
    if (row) {
        restartAnimations(row);
    }
    landingLight = setTimeout(() => {
        landedOn.value = "";
    }, 1600);
}

/**
 * Going to the message a quote quotes — what clicking the quote card does (`MessageBody`).
 *
 * A scroll rather than a tab, whenever the message is one of the rows already on the reel, because a
 * quote of something said in this room a minute ago is a pointer *within the conversation* and
 * opening it elsewhere loses the thing the reader was doing. The row is found in the DOM rather than
 * in `transcript`, which is the same question asked of the thing that actually has a position, and it
 * answers "and is it drawn right now" at the same time — a message paged out of the top is in neither.
 *
 * When it is not there, the shell's one door: the message opens as its own tab, which is what a link
 * to something out of reach has always done here.
 */
async function jumpTo(containerId: string): Promise<void> {
    await drawDownTo(containerId);
    const row = rowFor(containerId);
    const viewport = row ? scrollerFor(row) : undefined;
    if (!row || !viewport) {
        // `exact` (ADR 0028): the message is not among the rows this room has loaded, and handing it
        // back to the client that captures it would ask the same view the same question again.
        props.ctx.ui.open(containerId, { exact: true });
        return;
    }
    // Lit before the scroll rather than after it. `revealIn` keeps correcting for as long as the rows
    // above are still growing, and a reader who has to wait for that to finish before anything is
    // marked is a reader watching an unmarked screenful slide past.
    void land(containerId);
    /**
     * Centred, not merely "into view": a quoted message scrolled to the very bottom edge of the pane
     * arrives with nothing above it and reads as the end of the room rather than as an answer.
     *
     * And through `revealIn`, which moves this one viewport and nothing else. `scrollIntoView` walks
     * every scroller between the row and the document — out of the shadow root and into the shell's
     * panes — so jumping to a quote used to move the page under the tab strip as well.
     */
    await revealIn(viewport, () => rowFor(containerId));
}

onBeforeUnmount(() => clearTimeout(landingLight));

/**
 * Showing a message somebody found somewhere else (ADR 0059, ADR 0028).
 *
 * **Two requests, however far back it is** (ADR 0179). The window is loaded *around* the message —
 * the page before it and the page after it, by keyset — and that is the whole operation. What it
 * replaced widened the transcript to include everything between the newest message and the target and
 * then waited for all of it to arrive: on the room that reported this, a hit 5,881 messages back
 * meant reading and mounting all 5,881, and what the reader saw was six seconds of nothing followed
 * by the message opening in a tab instead.
 *
 * Three things still stand between a hit and the reader seeing it:
 *
 * - **the room may not be loaded yet.** A reveal arrives with the view, not after it, so the first
 *   step is to wait for the transcript rather than to conclude the message is not there;
 * - **it may be outside the window**, which is now the ordinary case rather than the deep one, and is
 *   what loading around it is for;
 * - **it may be a thread reply**, which is deliberately not in the channel at all — it lives in the
 *   panel beside it, and the panel has to be opened on the right parent first.
 *
 * `false` when none of that finds it — a message the mirror has never fetched, most often. The shell
 * then opens it in a tab, which is what a link to something out of reach has always done here.
 */
async function revealMessage(containerId: string): Promise<boolean> {
    // The room's own read has to have happened; the message itself need not be in the window.
    await settles(() => (loading.value ? undefined : true));
    traceOpen("rc: room loaded", messages.value.length);
    let entry = messages.value.find((row) => row.container.id === containerId);
    if (!entry) {
        // Not in the newest page — older than it, or newer than the copy that answered for it.
        entry = await loadAround(containerId);
        traceOpen("rc: loaded around the message", entry ? "found" : "missing");
    }
    if (!entry) {
        traceOpen("rc: message not found", undefined, "failed");
        return false;
    }

    if (entry.info.threadId) {
        /**
         * **A reply's thread is opened by its parent's container id, not by the id in `threadId`.**
         *
         * `threadId` is RocketChat's — the *message* id of the message that started the thread — and
         * `threadOf` holds a **container** id, because that is what `openThread` writes and what
         * `threadParent` looks rows up by. Writing one into the other left `threadParent` undefined,
         * so the panel never opened, so the reply was never drawn, so every search hit on a threaded
         * message fell through to opening it in a tab: one line of chat with no thread around it,
         * which is the exact failure the capture rule exists to prevent (ADR 0028).
         */
        const parent = messages.value.find((row) => row.info.messageId === entry.info.threadId);
        if (!parent) {
            // The reply is mirrored but the message it answers is not — a window that does not reach
            // it. There is no thread to open, and the shell's tab is the honest answer.
            return false;
        }
        threadOf.value = parent.container.id;
        panel.value = "threads";
        // The panel's rows, like the transcript's, draw nothing until their text is in hand.
        await loadBodies(messages.value.filter((row) => row.info.threadId === parent.info.messageId));
    }

    /**
     * **Give up the pin before scrolling anywhere.**
     *
     * A room opens pinned to its newest message, and `stickToBottom` puts it back there on every
     * event that might have moved it — a picture finishing loading, a page of history arriving. So a
     * jump that only scrolled was undone a moment later by whichever of those fired next, and the
     * reader watched the transcript slide back to the bottom having been shown nothing.
     *
     * Dropping the pin is what a reader scrolling away from the end does, and arriving somewhere
     * further up on purpose is the same intent. (`jumpTo` above has the same hazard and gets away
     * with it because a quote is followed on a room that has already settled.)
     */
    pinned.value = false;

    await drawDownTo(containerId);
    await nextTick();
    const row = await settles(() => rowFor(containerId));
    const viewport = row ? scrollerFor(row) : undefined;
    if (!row || !viewport) {
        traceOpen("rc: row never drawn", undefined, "failed");
        return false;
    }
    traceOpen("rc: message drawn", undefined, "shown");
    void land(containerId);
    /**
     * Centred rather than merely in view: a hit at the very bottom edge arrives with nothing above it
     * and reads as the end of the room rather than as an answer. Same reasoning as `jumpTo`.
     *
     * This used to scroll once and re-assert on the next frame, which covered a face loading and
     * nothing slower than that. A room is full of things that arrive later and change height — the
     * pictures in it, and every embedded container somebody has dropped into a message — and each one
     * above the target pushes it further down after the scroll has happened. Jumping years back, where
     * a whole screen of them mount at once, reliably landed nowhere near the message. `revealIn` holds
     * the target in the middle until it stops moving, and gives up the moment the reader scrolls.
     */
    await revealIn(viewport, () => rowFor(containerId));
    return true;
}

/**
 * Registered **only when this is the container's own view**.
 *
 * `ChatView` mounts this component with its own `ctx` and a `roomId`, so both would otherwise write
 * the same key in the registry. When there is a room list above us, it is the one that answers — it
 * has to select the room before there is a transcript to scroll.
 */
if (props.roomId === undefined) {
    props.ctx.onDispose(
        registerNavigator(props.ctx, {
            // No room list here: this component *is* the room, so a hit on the room itself is
            // already shown and a hit on a message is a scroll.
            reveal: (_roomId, messageId) => (messageId === undefined ? Promise.resolve(true) : revealMessage(messageId))
        })
    );
}

/**
 * One page of a room, from whichever end the reader is reaching for (ADR 0179).
 *
 * **Keyset paging over the tree's own order**, which since ADR 0069 *is* the order the messages were
 * said in. That is the whole reason this is three lines rather than the twelve-page sweep it replaces:
 * "the newest fifty" is a query the platform can answer, and so is "the fifty before this one" and
 * "the fifty after it", each at the same cost regardless of how far back it is.
 *
 * `desc` answers newest first, so a page taken from the older end arrives backwards and is turned
 * round here — the window is always oldest-first, because that is the order it is drawn in.
 */
async function readPage(options: { before?: string; after?: string }): Promise<{ rows: Stored[]; more: boolean }> {
    const descending = options.after === undefined;
    const answer = await props.ctx.containers.children(roomId.value, {
        limit: PAGE,
        dir: descending ? "desc" : "asc",
        ...(descending ? (options.before ? { after: options.before } : {}) : { after: options.after })
    });
    const rows = answer.items
        .filter((child) => child.type === "rocketchat-message")
        .map((child) => ({ container: child, info: readMessage(child) }));
    return { rows: descending ? rows.reverse() : rows, more: answer.nextCursor !== null };
}

/**
 * The window moved to sit around one message, wherever in the room it is (ADR 0179).
 *
 * **Two requests and a lookup**, and the cost does not depend on the distance: keyset paging asks
 * "the page before this id" and "the page after this id" directly, so a message 6,000 back costs what
 * one 6 back costs. That is the whole of the fix for a search hit that used to take six seconds and
 * then give up.
 *
 * The message itself is read rather than assumed: it may not be a child of this room at all — a hit
 * on another room, a container that has since been discarded by an import — and every one of those
 * ends the same way, with `undefined` and the shell opening it in a tab.
 */
async function loadAround(containerId: string): Promise<Stored | undefined> {
    const container = await maybeContainer(props.ctx.containers, containerId);
    if (!container || container.type !== "rocketchat-message" || container.parentId !== roomId.value) {
        return undefined;
    }
    const target: Stored = { container, info: readMessage(container) };

    const [before, after] = await Promise.all([
        readPage({ before: containerId }).catch(() => ({ rows: [], more: true })),
        readPage({ after: containerId }).catch(() => ({ rows: [], more: true }))
    ]);
    const rows = [...before.rows, target, ...after.rows];
    await loadBodies(rows);
    // Drawn whole: the message is in the middle of it, and the reader is taken there, not to an end.
    topDrawn.value = undefined;
    messages.value = rows;
    atOldest.value = !before.more;
    atNewest.value = !after.more;
    return target;
}

/** The oldest and newest containers in the window — the cursors every page is asked for against. */
function edges(): { oldest?: Stored; newest?: Stored } {
    return { oldest: messages.value[0], newest: messages.value.at(-1) };
}

/**
 * The text of every message about to be drawn, fetched before it is — in **one** request.
 *
 * This used to ask for each message on its own, eight at a time. Forty messages is a page of this
 * transcript, so a page cost forty round trips and forty permission checks, and paging up cost forty
 * more; it is the whole of what "the chat takes seconds to load" measured, and what "countless small
 * requests" was looking at. `contents` asks for all of them together (§5, `ContainerApi.contents`).
 */
async function loadBodies(rows: Stored[]): Promise<void> {
    const asking = roomId.value;
    const described = rows.map(bodyRow);
    const wanted = wantedBodies(described, bodies.value, Date.now());
    if (wanted.length > 0) {
        let texts: Map<string, string> | undefined;
        try {
            texts = await props.ctx.containers.contents(wanted.map((row) => row.id));
        } catch (error) {
            // Nothing recorded: a read that failed says nothing about what the messages hold, and
            // recording it as empty was a page of blank messages that were never asked about again.
            props.ctx.log.debug("could not read the text of these messages", { error: String(error) });
        }
        if (roomId.value !== asking) {
            return;
        }
        bodiesFailed.value = texts === undefined;
        bodies.value = recordBodies(wanted, bodies.value, texts, Date.now());
    }
    scheduleBodyRetry();
}

/**
 * **A message's text, read again because the platform says it changed** (ADR 0135).
 *
 * The mirror makes a message and writes its words a moment later, and rewrites them on an edit; the
 * platform announces the write once the document settles (`change: "content"`). So the text is asked
 * for exactly then, and what comes back is believed — this replaced a timer that asked every two
 * seconds for half a minute in case a write had landed that nobody announced. Coalesced, because a
 * mirror pass writes a room's worth at once.
 */
const staleBodies = new Set<string>();
let staleTimer: ReturnType<typeof setTimeout> | undefined;

function bodyChanged(containerId: string): void {
    if (!inSight().some((row) => row.container.id === containerId)) {
        return;
    }
    staleBodies.add(containerId);
    clearTimeout(staleTimer);
    staleTimer = setTimeout(() => void rereadBodies(), 100);
}

async function rereadBodies(): Promise<void> {
    const asking = roomId.value;
    const rows = inSight()
        .filter((row) => staleBodies.has(row.container.id))
        .map(bodyRow);
    staleBodies.clear();
    if (rows.length === 0) {
        return;
    }
    try {
        const texts = await props.ctx.containers.contents(rows.map((row) => row.id));
        if (roomId.value === asking) {
            bodies.value = settledBodies(rows, bodies.value, texts, Date.now());
        }
    } catch (error) {
        props.ctx.log.debug("could not read a changed message again", { error: String(error) });
    }
}

onBeforeUnmount(() => clearTimeout(staleTimer));

function bodyRow(entry: Stored): BodyRow {
    return {
        id: entry.container.id,
        editedAt: entry.info.editedAt,
        createdAt: entry.container.createdAt,
        hasText: entry.info.hasText
    };
}

/**
 * Asking again for texts whose read **failed** — the one thing no change event will ever say.
 *
 * A write that has not landed yet is not waited for here: the platform announces it when it does
 * (ADR 0135, {@link bodyChanged}). A failure backs off, and gives up after a handful of tries; the
 * next change in the room reloads anyway, which asks again.
 */
let bodyRetry: ReturnType<typeof setTimeout> | undefined;
let bodyFailures = 0;

function scheduleBodyRetry(): void {
    clearTimeout(bodyRetry);
    bodyRetry = undefined;
    if (!bodiesFailed.value) {
        bodyFailures = 0;
        return;
    }
    bodyFailures += 1;
    if (bodyFailures > 5) {
        return;
    }
    bodyRetry = setTimeout(() => void loadBodies(inSight()), Math.min(30_000, 1000 * 2 ** bodyFailures));
}

onBeforeUnmount(() => clearTimeout(bodyRetry));

/**
 * The messages that will be on screen: the window, plus whatever an open thread holds.
 *
 * Since ADR 0179 the window *is* what gets drawn — all of it, if not all at once ({@link topDrawn}) —
 * so this no longer has to work out a tail. The only thing it adds is the panel, whose replies are
 * deliberately not in the transcript.
 */
function inSight(): Stored[] {
    const rows = messages.value;
    const parent = rows.find((entry) => entry.container.id === threadOf.value);
    if (!parent) {
        return transcriptRows(rows);
    }
    return [...transcriptRows(rows), parent, ...rows.filter((entry) => entry.info.threadId === parent.info.messageId)];
}

/**
 * Opening a room: the newest page of it, and the room's own row.
 *
 * **Nothing here talks to RocketChat.** What is on screen comes from the platform's own copy — the
 * room row, its messages, their text — so opening a conversation costs what reading our database
 * costs, and a chat server that is slow, unreachable or asleep cannot make this pane slow. Fetching
 * is `opened()`'s job, after the transcript is up.
 *
 * **One page, not the room.** This used to page every child of the room — twelve requests of two
 * hundred — and sort them here. On a room with eight thousand messages that read the oldest 2,400 and
 * silently dropped the rest, which is the bug ADR 0069 and ADR 0179 exist to remove. The newest page
 * is now one request, and it is the same one request whether the room holds fifty messages or fifty
 * thousand.
 */
async function load(): Promise<void> {
    failure.value = "";
    // Asked for alongside the room's own row rather than after it: the page needs only the id, and
    // the two reads are the start of everything the reader is waiting to see.
    const reading = readPage({});
    reading.catch(() => undefined);
    try {
        const container = await props.ctx.containers.get(roomId.value);
        traceOpen("rc: room read");
        reachedStart.value = readRoom(container).reachedStart;

        // The server is for the faces and the header, not for the messages: a lookup that failed is
        // drawn without them, and the next reload asks again, rather than failing the whole room.
        // The newest page is one read, answered by this machine's copy where it holds the room
        // (ADR 0135): a room the desktop app holds is drawn without waiting for the network, which on
        // a slow connection was the whole of "the chat loads forever". What changes afterwards
        // arrives as changes, below.
        const [page, owner] = await Promise.all([
            reading,
            findServer(container).catch((error: unknown) => {
                props.ctx.log.debug("could not find the server above a room", { error: String(error) });
                return undefined;
            })
        ]);
        traceOpen("rc: newest page read", page.rows.length);
        await loadBodies(page.rows);
        traceOpen("rc: bodies read");

        room.value = container;
        server.value = owner;
        seedServerParts(owner, container);
        // A page sharing nothing with what is drawn — a room being opened, the present gone back to —
        // is drawn from its newest end. One that does (a refresh, the read after a first fetch) keeps
        // what is drawn, and its new messages arrive the way messages do.
        const drawnNow = new Set(transcript.value.map((entry) => entry.container.id));
        const fresh = !page.rows.some((row) => drawnNow.has(row.container.id));
        const firstScreen: string[] = [];
        if (fresh) {
            opening = firstScreen;
        }
        messages.value = page.rows;
        if (fresh) {
            topDrawn.value = drawnFrom(channel.value, FIRST_DRAWN);
        }
        atNewest.value = true;
        // A newest page with nothing above it is the whole room, whatever the room's row says about
        // how far back the mirror has been.
        atOldest.value = !page.more;
        void loadServerParts(owner);
        if (fresh) {
            await drawFirstScreen(firstScreen);
            traceOpen("rc: first screen drawn", firstScreen.length);
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

/**
 * A room's first screen: its newest messages and as many more as it takes to fill the pane, shown
 * together once they have settled ({@link opening}) — then the rest of the page, above them.
 *
 * Filled by measuring rather than by counting, because a row is anything from one line to a
 * screenshot, and a first screen that fell short would have its rows pushed down the moment the ones
 * above arrived: the transcript is laid out from the top. Measuring is safe here, as it is for
 * settling, because hidden rows still take their space. Filled means what {@link fillTheView} calls
 * enough to scroll: a reader who scrolls up reaches {@link NEAR_TOP}, and that draws the next step.
 */
async function drawFirstScreen(rows: string[]): Promise<void> {
    const room = roomId.value;
    try {
        await nextTick();
        while (topDrawn.value !== undefined && roomId.value === room && !paneFilled()) {
            topDrawn.value = drawnFrom(channel.value, DRAWN_STEP, topDrawn.value);
            await nextTick();
        }
    } finally {
        if (opening === rows) {
            opening = undefined;
        }
    }
    if (roomId.value !== room) {
        return;
    }
    if (rows.length > 0) {
        showWhenSettled(rows);
    }
    void drawTheRest(room);
}

/** Whether what is drawn can be scrolled, as {@link fillTheView} means it. A pane not laid out counts as full. */
function paneFilled(): boolean {
    const element = log.value;
    return !element || element.scrollHeight > element.clientHeight + NEAR_TOP;
}

/** Bumped by each run of {@link drawTheRest}, so an older run stops. */
let drawing = 0;

/**
 * The rest of the window, above the first screen, a few messages at a time.
 *
 * Each step waits for the one before it to settle — a frame at the least — so the reader can scroll
 * and type while this runs, and every step is placed against real heights. A reader who scrolls up
 * into what is not drawn yet does not wait for it: reaching the top draws the next step at once
 * ({@link pageTowards}).
 */
async function drawTheRest(room: string): Promise<void> {
    const run = ++drawing;
    while (topDrawn.value !== undefined) {
        await whenSettled();
        if (drawing !== run || roomId.value !== room) {
            return;
        }
        await drawOlder();
    }
}

/** The next few messages above what is drawn, from the window in memory, the reader kept where they are. */
async function drawOlder(): Promise<void> {
    if (topDrawn.value === undefined) {
        return;
    }
    const held = pinned.value ? undefined : captureAnchor();
    topDrawn.value = drawnFrom(channel.value, DRAWN_STEP, topDrawn.value);
    await nextTick();
    if (held) {
        anchor = held;
        holdAnchor();
    }
}

/**
 * A message in the window that is not drawn yet, drawn — with everything below it — so there is a
 * row to go to. A quote or a search hit can point above what the rest of the page has reached.
 */
async function drawDownTo(containerId: string): Promise<void> {
    const at = channel.value.findIndex((row) => row.container.id === containerId);
    if (at !== -1 && at < drawnStart.value) {
        topDrawn.value = at === 0 ? undefined : containerId;
        await nextTick();
    }
}

/**
 * A message that has just changed, put into the window — **without re-reading the room**.
 *
 * This is what replaced a reload on every container change, and on a big room it is the difference
 * between a message arriving and the pane spending a second re-reading eight thousand containers to
 * find it. The event names the container; the window takes it from there.
 *
 * Three cases, and the middle one is the one that used to be wrong:
 *
 * - **already in the window** — an edit, a reaction, a reply count. Replaced in place.
 * - **new, and the window is at the present** — appended. This is a message arriving.
 * - **new, and the reader has paged away** — *ignored*. Somebody reading last year does not want
 *   today's chat spliced in underneath, and the button that says "jump to the present" is how they
 *   come back to it.
 */
async function absorbChange(containerId: string): Promise<void> {
    if (isOutgoing(roomId.value, containerId)) {
        // A sent draft whose state moved: the service naming what it became, another window failing it.
        const draft = await maybeContainer(props.ctx.containers, containerId);
        if (draft && readSending(draft)?.adoptedAs) {
            // Handed over: the same as its deletion, which is the service's next write.
            outgoingGone(containerId);
            handOver(containerId);
        } else if (draft) {
            refreshOutgoing(roomId.value, draft);
        }
        return;
    }
    const before = messages.value.find((row) => row.container.id === containerId);
    const known = before !== undefined;
    if (!known && !atNewest.value) {
        return;
    }
    const container = await maybeContainer(props.ctx.containers, containerId);
    if (!container || container.type !== "rocketchat-message") {
        return;
    }
    // Turned into what was written (ADR 0025): the body held is RocketChat's translation of it.
    const written = (container.config as Record<string, unknown> | null)?.written;
    if (
        before &&
        typeof written === "string" &&
        (before.container.config as Record<string, unknown> | null)?.written !== written
    ) {
        const next = new Map(bodies.value);
        next.delete(containerId);
        bodies.value = next;
    }
    const arrival = { container, info: readMessage(container) };
    if (arrival.info.viaSearch && !known) {
        // Filed by a click on a search hit, so it is not part of this room's window and would draw
        // itself as the newest message however old it is (`lib/window.ts`).
        return;
    }
    await loadBodies([arrival]);
    messages.value = absorb(messages.value, arrival);
}

/** The {@link absorbChange} reads that have not finished, in the order the changes arrived. */
const changesInFlight = new Set<Promise<void>>();

/**
 * A sent draft going, which is the service having turned it into its message — the pending row
 * dropped **once what came before the deletion has been drawn**.
 *
 * The service names the message on the draft, the mirror writes the message, and only then is the
 * draft deleted, so the events arrive in that order. But a deletion needs no read and each of the
 * others needs one or two, so dropping the row on the spot took it off screen while the message was
 * still being read: measured at 400 ms of latency, the message was gone for 560–680 ms between the
 * "Sending…" row and itself. Waiting on the reads already under way keeps one of the two on screen,
 * and the message takes the row's place under the same key (`sentAs`).
 */
function handOver(draftId: string): void {
    const room = roomId.value;
    void Promise.allSettled([...changesInFlight]).then(() => dropOutgoing(room, draftId));
}

/**
 * The room's own row, and anything the window has been told about, read again once for a burst.
 *
 * Coalesced, because a page of history arrives as fifty separate creations in the space of a second
 * and each one of them is a change on this room. What is coalesced is now much smaller than it was:
 * the *messages* are spliced in one at a time by {@link absorbChange}, and this is left with the
 * room's row — the unread count, the topic, the editing policy.
 */
let reloadPending: ReturnType<typeof setTimeout> | undefined;
function reloadSoon(): void {
    clearTimeout(reloadPending);
    reloadPending = setTimeout(() => {
        void (async () => {
            const container = await maybeContainer(props.ctx.containers, roomId.value);
            if (container) {
                room.value = container;
                reachedStart.value = readRoom(container).reachedStart;
            }
        })();
    }, 300);
}

onBeforeUnmount(() => clearTimeout(reloadPending));

/**
 * The server this room is under, for the faces and for our own handle.
 *
 * Walked rather than counted: a room is two levels under its server now that the sections are
 * containers, and it was one before them. Both trees exist.
 */
async function findServer(from: Container): Promise<Container | undefined> {
    let current: Container | undefined = from;
    for (let step = 0; step < 4 && current?.parentId; step += 1) {
        // See `MessageView`: a room shared on its own has a server above it this reader may not
        // see, which the batch route answers without a 404.
        current = await maybeContainer(props.ctx.containers, current.parentId);
        if (current?.type === "rocketchat-server") {
            return current;
        }
    }
    return undefined;
}

/** Asks the service for one more page of this room's past. Returns whether the room began there. */
async function pull(): Promise<boolean> {
    const answer = (await props.ctx.rpc({ containerId: roomId.value, action: "history" })) as {
        reachedStart?: boolean;
    };
    return answer?.reachedStart === true;
}

/**
 * Scrolling to an end: one page from it, and one page off the other end.
 *
 * **The dropping is the point.** A transcript that only ever grew was the other half of what made a
 * big room unusable — eight thousand `MessageRow`s mounted, each with its avatar, its reactions and
 * possibly an embedded container, none of them ever released. Paging up now drops what is off the
 * bottom and paging down drops what is off the top, so the DOM is a fixed cost whatever the reader
 * does (ADR 0179).
 *
 * **The reader's place is kept by a row, not by an end** ({@link holdAnchor}). This used to hold the
 * distance to the far end — to the bottom when paging up — which is right only while nothing comes
 * off that far end. Once the window is full every page drops as much as it adds, so the view moved
 * by the height of what was dropped: paging up put the reader straight back at the top, where
 * `scrollTop` had not changed and no scroll event fired to ask for the next page. That is "when I
 * reach the top and keep scrolling it does not realise, and scrolling back a bit fixes it".
 *
 * And the page **waits for its own rows to settle** before it lets go of `paging`, so the next page
 * is asked for against real heights — and then asks again itself if the reader is still at the edge
 * ({@link checkEdges}), because a reader pushing against the top produces no scroll events at all.
 */
async function pageTowards(end: End): Promise<boolean> {
    if (paging.value || loading.value) {
        return false;
    }
    if (end === "older" && topDrawn.value !== undefined) {
        // What is above is in memory and only not drawn yet ({@link drawTheRest}): drawn now, no request.
        await drawOlder();
        void nextTick(() => checkEdges());
        return true;
    }
    if (end === "older" ? atOldest.value : atNewest.value) {
        return false;
    }
    const { oldest, newest } = edges();
    const cursor = end === "older" ? oldest?.container.id : newest?.container.id;
    if (!cursor) {
        return false;
    }

    paging.value = true;
    pagingEnd.value = end;
    const asking = roomId.value;
    let landed = false;
    try {
        const page = await readPage(end === "older" ? { before: cursor } : { after: cursor });
        if (roomId.value !== asking) {
            return false;
        }
        if (page.rows.length === 0) {
            // Nothing above (or below) after all. Said once and remembered, or the scroll position
            // that triggered this asks again on every frame.
            if (end === "older") {
                atOldest.value = true;
            } else {
                atNewest.value = true;
            }
            return false;
        }
        await loadBodies(page.rows);
        if (roomId.value !== asking) {
            return false;
        }
        // Taken now rather than before the request: the reader may have scrolled while it was out.
        const held = pinned.value ? undefined : captureAnchor();
        const windowed = extend(messages.value, page.rows, end);
        messages.value = windowed.rows;
        if (end === "older") {
            atOldest.value = !page.more;
            // Rows came off the bottom, so the present is no longer on screen — and the reader has to
            // be able to get back to it.
            if (windowed.trimmed) {
                atNewest.value = false;
                pinned.value = false;
            }
        } else {
            atNewest.value = !page.more;
            if (windowed.trimmed) {
                atOldest.value = false;
            }
        }

        await nextTick();
        if (held) {
            anchor = held;
            holdAnchor();
        }
        await whenSettled();
        landed = true;
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
        // A page that could not be fetched is not a page that will arrive if asked again immediately.
        return false;
    } finally {
        paging.value = false;
    }
    if (landed) {
        // Still at the edge — a short page, or a reader who kept pushing — asks for the next one.
        void nextTick(() => checkEdges());
    }
    return true;
}

/**
 * "Import the whole history", from the top of the transcript (ADR 0069).
 *
 * The room is read again from RocketChat, from now back to its first message, and what is mirrored
 * now is replaced by it. That is a re-import rather than a page above what is here, because a page
 * above what is here is exactly the operation that put nine years of backfill after two months of
 * live messages and hid everything said since.
 *
 * Answered immediately, and **watched as a job rather than as a stream of changes** (ADR 0179). The
 * import runs in the plugin's service; what this view does while it runs is ask how far it has got,
 * every couple of seconds, and say so. Every message the import writes is still a change on this
 * room, and taking each one as something to draw — a read, a text fetch, a row mounted and one
 * dropped — was a request pair per message through the desktop app's main process for as long as the
 * import lasted. The transcript is read again once, when it is over.
 */
const importing = ref(false);

async function importWholeRoom(): Promise<void> {
    importing.value = true;
    try {
        await props.ctx.rpc({ containerId: roomId.value, action: "reimport", payload: { full: true } });
        await checkImport();
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        importing.value = false;
    }
}

/** What the service says about an import of this room (`importStatus`), while one is running. */
interface ImportRun {
    phase: "reading" | "writing";
    read: number;
    written: number;
    total: number;
}
const importRun = ref<ImportRun | undefined>();
let importPoll: ReturnType<typeof setTimeout> | undefined;

async function checkImport(): Promise<void> {
    clearTimeout(importPoll);
    const asking = roomId.value;
    let run: ImportRun | undefined;
    try {
        const answer = (await props.ctx.rpc({ containerId: asking, action: "importStatus" })) as
            | ({ running?: boolean } & Partial<ImportRun>)
            | undefined;
        if (answer?.running) {
            run = {
                phase: answer.phase === "writing" ? "writing" : "reading",
                read: answer.read ?? 0,
                written: answer.written ?? 0,
                total: answer.total ?? 0
            };
        }
    } catch (error) {
        // A service that predates the question, a reader who may not ask it, no network: nothing to say.
        props.ctx.log.debug("could not ask whether this room is being imported", { error: String(error) });
    }
    if (roomId.value !== asking) {
        return;
    }
    const wasRunning = importRun.value !== undefined;
    importRun.value = run;
    if (run) {
        importPoll = setTimeout(() => void checkImport(), 2000);
    } else if (wasRunning) {
        // Over: the room holds what was imported and nothing this window was showing before it.
        await load();
    }
}

async function stopImport(): Promise<void> {
    try {
        await props.ctx.rpc({ containerId: roomId.value, action: "stopFetching" });
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    }
}

watch(
    roomId,
    () => {
        importRun.value = undefined;
        void checkImport();
    },
    { immediate: true }
);
onBeforeUnmount(() => clearTimeout(importPoll));

/**
 * An import started from somewhere else — the tree's "Fetch the whole history", another window —
 * is noticed by the messages it writes: while they arrive, whether one is running is asked again, at
 * most every five seconds.
 */
let importAskedAt = 0;
function arrivalsMayBeAnImport(): void {
    if (Date.now() - importAskedAt < 5000) {
        return;
    }
    importAskedAt = Date.now();
    void checkImport();
}

const importLine = computed(() => {
    const run = importRun.value;
    if (!run) {
        return "";
    }
    if (run.phase === "writing") {
        return `Importing the whole history: writing ${run.written.toLocaleString()} of ${run.total.toLocaleString()} messages…`;
    }
    return `Importing the whole history: ${run.read.toLocaleString()} messages read from RocketChat so far…`;
});

/**
 * Back to the present, from wherever the reader has paged to.
 *
 * The counterpart of the window being bounded: once rows have been dropped off the bottom there is no
 * amount of scrolling that reaches the newest message, so there has to be a way back that is not
 * scrolling. It is the same operation as opening the room.
 */
async function toPresent(): Promise<void> {
    await load();
    await stickToBottom(true);
}

/**
 * More history until there is enough of it to scroll.
 *
 * A page that does not fill the pane cannot be scrolled to the top of, so without this a short first
 * page is where the conversation stops — the reader has nothing to pull on and no button to press,
 * because this is a scroll and not a button.
 */
async function fillTheView(): Promise<void> {
    // Bounded, and it stops the moment a round adds nothing.
    //
    // This used to be `showOlder()` calling `fillTheView()` calling `showOlder()`, with no floor under
    // it: a room whose history could not be fetched — an empty one, a request that failed — never
    // reached its start, never gained a message, and asked again as fast as the browser could send it.
    // Four hundred requests a second, of which the visible symptom is "chat is slow".
    for (let round = 0; round < 20; round += 1) {
        const element = log.value;
        if (!element || !hasOlder.value || paging.value) {
            return;
        }
        if (element.scrollHeight > element.clientHeight + NEAR_TOP) {
            return;
        }
        if (!(await pageTowards("older"))) {
            return;
        }
    }
}

function onScroll(): void {
    const element = log.value;
    if (!element) {
        return;
    }
    /*
     * Reading upwards gives up the pin, and coming back to the end takes it again. This is the only
     * place the reader decides it; everywhere else it is decided by what arrived.
     *
     * Being at the end always keeps it. Leaving the end gives it up **only while the reader is
     * scrolling** ({@link readerAt}): a scroll with no wheel, touch, key or scrollbar press behind it
     * is the layout moving the scroller, and the layout never decides where the reader wants to be.
     */
    // Only the end of the *room* is worth holding on to. The bottom of a window paged away from the
    // present is where the next page lands, and pinned there it scrolled the reader down onto each new
    // page as it arrived — which reached the bottom again, and asked for another.
    if (atBottom() && atNewest.value) {
        pinned.value = true;
    } else if (readerIsScrolling()) {
        pinned.value = false;
    }
    anchor = captureAnchor();
    checkEdges();
}

/**
 * Near an end, ask for the page beyond it.
 *
 * Reaching the bottom of a window that has been paged away from the present asks for the page below
 * it, which is the only way back down through a room a page at a time.
 *
 * Called from more than the scroll event, and that is the fix for the edges. A scroller already at
 * `scrollTop` 0 fires **no** scroll event however hard the reader pushes, so a page that was refused
 * because another was still out — or one that landed and left the reader at the edge — was never asked
 * for again until they scrolled the other way first. So the reader's own input asks too
 * ({@link pushAtEdge}), and every page that lands asks once more.
 */
function checkEdges(): void {
    const element = log.value;
    if (!element || loading.value || paging.value) {
        return;
    }
    if (element.scrollTop < NEAR_TOP) {
        void pageTowards("older");
    } else if (element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_TOP) {
        void pageTowards("newer");
    }
}

/**
 * The reader pushing towards an end — a wheel, a swipe or a key — whether or not anything scrolled.
 *
 * Only in the direction of the push, so a wheel turned downwards at the top of a short window does not
 * fetch last year.
 */
function pushAtEdge(towards: End): void {
    const element = log.value;
    if (!element || loading.value || paging.value) {
        return;
    }
    if (
        towards === "older"
            ? element.scrollTop < NEAR_TOP
            : element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_TOP
    ) {
        void pageTowards(towards);
    }
}

function onWheel(event: WheelEvent): void {
    noteReader(event);
    if (event.deltaY !== 0) {
        pushAtEdge(event.deltaY < 0 ? "older" : "newer");
    }
}

/** Where the finger was last, so a move can say which way it went. */
let touchY: number | undefined;

function onTouchStart(event: TouchEvent): void {
    noteReader(event);
    touchY = event.touches[0]?.clientY;
}

function onTouchMove(event: TouchEvent): void {
    noteReader(event);
    const y = event.touches[0]?.clientY;
    if (y === undefined || touchY === undefined) {
        touchY = y;
        return;
    }
    const moved = y - touchY;
    touchY = y;
    // A finger moving down drags the content down, which is scrolling towards the top.
    if (Math.abs(moved) >= 1) {
        pushAtEdge(moved > 0 ? "older" : "newer");
    }
}

const KEYS_UP = new Set(["ArrowUp", "PageUp", "Home"]);
const KEYS_DOWN = new Set(["ArrowDown", "PageDown", "End", " "]);

function onKeydown(event: KeyboardEvent): void {
    noteReader(event);
    if (KEYS_UP.has(event.key)) {
        pushAtEdge("older");
    } else if (KEYS_DOWN.has(event.key)) {
        pushAtEdge("newer");
    }
}

/**
 * **The row the reader is looking at**, and where in the pane it is.
 *
 * The first shown row whose bottom is below the top of the pane: the one at the top of what is being
 * read. Hidden rows are passed over, because they are the ones still changing size. Kept on every
 * scroll and re-applied whenever the transcript changes height underneath a reader who is not pinned
 * to the end — a page arriving above, rows dropped below, an embed above the view finishing — so
 * nothing but the reader moves what the reader sees.
 */
interface Anchor {
    id: string;
    offset: number;
    /** Where the row was on the screen, and how wide the pane was, for {@link unmovedOnScreen}. */
    screen: number;
    width: number;
}
let anchor: Anchor | undefined;

function messageRow(containerId: string): HTMLElement | undefined {
    return (
        log.value?.querySelector<HTMLElement>(
            `[data-slot=chat-message][data-container-id="${CSS.escape(containerId)}"]`
        ) ?? undefined
    );
}

function captureAnchor(): Anchor | undefined {
    const element = log.value;
    if (!element) {
        return undefined;
    }
    const top = element.getBoundingClientRect().top;
    const rows = [...element.querySelectorAll<HTMLElement>("[data-slot=chat-message]")];
    // In document order, so a binary search finds the first row reaching below the top of the pane.
    let low = 0;
    let high = rows.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (rows[middle]!.getBoundingClientRect().bottom > top) {
            high = middle;
        } else {
            low = middle + 1;
        }
    }
    for (let index = low; index < rows.length; index += 1) {
        const row = rows[index]!;
        if (row.dataset.settling === undefined && row.dataset.containerId) {
            const screen = row.getBoundingClientRect().top;
            return { id: row.dataset.containerId, offset: screen - top, screen, width: element.clientWidth };
        }
    }
    return undefined;
}

/** Puts the anchored row back where it was in the pane. Idempotent: a second call moves nothing. */
function holdAnchor(): void {
    const element = log.value;
    const held = anchor;
    if (!element || !held) {
        return;
    }
    const row = messageRow(held.id);
    if (!row) {
        return;
    }
    const drift = row.getBoundingClientRect().top - element.getBoundingClientRect().top - held.offset;
    if (Math.abs(drift) >= 1) {
        element.scrollTop += drift;
    }
}

/**
 * Whether the anchored row is still where the reader saw it **on the screen**, in a pane of the same
 * width — as opposed to {@link holdAnchor}, which keeps it where it was **in the pane**.
 *
 * The two only disagree when the pane itself moves on the screen, and on the phone that happens every
 * time the shell's bars come back or go away: the page gives up or takes the header's height at its
 * top, and the shell scrolls the view by the same amount in the same frame so the text under the
 * finger stays put (`MobilePage.vue`). Holding the anchor in the pane afterwards undid exactly that,
 * and the transcript jumped by the header's height whenever the bars reappeared (2026-10-01: "when I
 * scroll up so the top and bottom controls appear, the chat jumps a bit; documents do not").
 */
function unmovedOnScreen(): boolean {
    const element = log.value;
    const held = anchor;
    if (!element || !held || element.clientWidth !== held.width) {
        return false;
    }
    const row = messageRow(held.id);
    return row !== undefined && Math.abs(row.getBoundingClientRect().top - held.screen) < 1;
}

/**
 * Opening a thread: its replies are fetched before the panel appears, for the same reason.
 *
 * It names the **threads** panel as well as the thread, so that the arrow in the corner has a list to
 * go back to. A thread opened straight from a message — the reply count under it, the hover bar, the
 * menu — would otherwise close the whole panel on the way back, which reads as the button failing.
 */
async function openThread(container: Container): Promise<void> {
    const parent = messages.value.find((entry) => entry.container.id === container.id);
    const replies = parent ? messages.value.filter((entry) => entry.info.threadId === parent.info.messageId) : [];
    await loadBodies([...(parent ? [parent] : []), ...replies]);
    threadOf.value = container.id;
    panel.value = "threads";
}

/**
 * Starting a discussion, from the room or from one of its messages.
 *
 * The message is optional and is what RocketChat calls `pmid`: with one, the channel keeps a notice
 * saying where the conversation went, which is the difference between a discussion somebody can find
 * later and a room that appears in the rail with no explanation.
 */
function startDiscussion(from?: Entry): void {
    discussionFrom.value = from
        ? { messageId: from.info.messageId, preview: oneLine(bodyOf(from.container) || from.container.title) }
        : undefined;
    startingDiscussion.value = true;
}

/** Opens the forward dialog for a message. */
function startForward(entry: Entry): void {
    forwarding.value = {
        messageId: entry.info.messageId,
        preview: oneLine(bodyOf(entry.container) || entry.container.title),
        author: speakerName(entry.info)
    };
}

/**
 * A discussion that has just been made: into the panel's list, and then into the room itself.
 *
 * The listing first, because the room is only in the rail once the mirror pass that followed the
 * create has been read back — and going there before that leaves a click on a container id nothing
 * has heard of. When the service could not find it either (a subscription that has not landed), the
 * list is still refreshed and the room turns up on the next pass, which is the honest failure.
 */
async function discussionCreated(made: { containerId?: string }): Promise<void> {
    await loadServerParts(server.value);
    const container = siblings.value.find((entry) => entry.id === made.containerId);
    if (container) {
        goToRoom(container);
    }
}

/** "Check now": the platform forwards it to this plugin's service, which reads the server (ADR 0010). */
async function refresh(): Promise<void> {
    refreshing.value = true;
    try {
        await props.ctx.rpc({ containerId: roomId.value, action: "refresh" });
        await load();
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        refreshing.value = false;
    }
}

/**
 * Reading a room is what marks it read (§7.7's badge, and every chat client there is).
 *
 * The service does both halves — it tells RocketChat, then zeroes `config.unread` — because the count
 * is the server's and not ours: zeroing it here alone would last until the next mirror pass read the
 * subscription back. So this is one call and no local edit, and the badge goes out when the container
 * change arrives, the same way it would if somebody had read the room on their phone.
 *
 * Driven by the count rather than by the mount, which is what makes it cover the second case: a
 * message arriving in a room that is already open on screen. That is a conversation being read as it
 * happens, and a badge for a line the reader is looking at is the thing this whole feature is about.
 *
 * Bounded three ways, because the trigger is a value the mirror rewrites whenever the server says so
 * — on a socket event, and on the fallback pass every half minute (ADR 0069): one call
 * in flight at a time, nothing at all when the count is already zero, and nothing ever again on this
 * room once the platform has refused — a reader with `view` on somebody else's account may not mark
 * anything, and asking again on every pass would be a request a minute for an answer that will not
 * change.
 */
let marking = false;
let markRefused = false;

async function markRead(): Promise<void> {
    if (marking || markRefused || (info.value?.unread ?? 0) <= 0) {
        return;
    }
    marking = true;
    try {
        await props.ctx.rpc({ containerId: roomId.value, action: "read" });
    } catch (error) {
        // Never on screen. Failing to mark a room read is not something the reader asked for and not
        // something they can act on, and a red bar over a conversation they can otherwise read would
        // be the most alarming possible way to say "the badge is still there".
        markRefused = true;
        props.ctx.log.debug("could not mark this room read", { error: String(error) });
    } finally {
        marking = false;
    }
}

watch(
    () => info.value?.unread ?? 0,
    () => void markRead()
);

/**
 * Keeping the newest message in sight.
 *
 * Only when the reader is already at the bottom: a conversation that yanks itself downwards while
 * somebody is reading yesterday's messages is the single most irritating thing a chat client does.
 */
const STICK_WITHIN = 120;

function atBottom(): boolean {
    const element = log.value;
    return !element || element.scrollHeight - element.scrollTop - element.clientHeight < STICK_WITHIN;
}

/**
 * **Whether the end is where we mean to be**, which is not the same question as whether we are there.
 *
 * Scrolling to the bottom once, on the tick after the messages render, is not enough and was what this
 * did. A message is not finished when it is in the DOM: an attachment loads, a picture decodes, and an
 * embedded container is mounted through the platform — a whole plugin instance in a shadow root, two
 * async hops away — and every one of those arrives *after* the scroll and adds its height below the
 * reader. Measured on opening a DM with eleven embeds in it: the transcript settled 1283px short, a
 * page and a half above the newest message, and stayed there. It reads as a chat client that opens in
 * the middle of last week.
 *
 * So the intent is kept rather than the position, and the observer below re-applies it every time the
 * transcript changes height. It is dropped the moment the reader scrolls away from the end, which is
 * the rule this had already: `onScroll` is what clears it, and coming back within `STICK_WITHIN`
 * restores it.
 */
const pinned = ref(true);

/**
 * **When the reader last touched the transcript**, which is the only thing allowed to give up the pin.
 *
 * This used to be inferred from the scroll event itself — `scrollTop` went up and the content did not
 * shrink, so it must have been the reader — and every version of that inference had a case where
 * layout alone satisfied it. A scroller clamps its own `scrollTop` when content above shrinks; the
 * browser's scroll anchoring nudges it when an embed above the view changes size; and when one embed
 * shrinks while another grows in the same frame, the total height has not shrunk and `scrollTop` has
 * gone up, which is exactly what a reader looks like. That dropped the pin with nobody touching
 * anything, and every embed that finished afterwards pushed the newest message further off the
 * screen: "sometimes, when opening it, it does not scroll to the most recent message after all the
 * embeds loaded" (2026-09-13, a room ending in six messages with files).
 *
 * So the question is asked of the input instead of the position. A wheel, a touch, a scroll key or a
 * press on the scrollbar marks the reader as present; a scroll that arrives within {@link READER_WINDOW}
 * of one, and leaves the end, is theirs. Nothing the layout does can produce any of those events.
 */
let readerAt = 0;
/** A press on the scrollbar lasts as long as the button is held, however long the drag takes. */
let readerHolding = false;
const READER_WINDOW = 600;

const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

function noteReader(event: Event): void {
    if (event instanceof KeyboardEvent && !SCROLL_KEYS.has(event.key)) {
        return;
    }
    readerAt = performance.now();
    if (event.type === "pointerdown") {
        readerHolding = true;
        // A finger that starts a pan never sends `pointerup`: the browser takes the gesture over and
        // ends the pointer with `pointercancel`. Waiting for `pointerup` alone left every swipe on a
        // phone holding the transcript "touched" until the next tap.
        const release = (): void => {
            readerHolding = false;
            readerAt = performance.now();
            window.removeEventListener("pointerup", release);
            window.removeEventListener("pointercancel", release);
        };
        window.addEventListener("pointerup", release);
        window.addEventListener("pointercancel", release);
    }
}

function readerIsScrolling(): boolean {
    return readerHolding || performance.now() - readerAt < READER_WINDOW;
}

function toBottom(): void {
    const element = log.value;
    if (!element) {
        return;
    }
    element.scrollTop = element.scrollHeight;
}

/**
 * **This may raise the pin and must never lower it.** Only the reader gives it up, by scrolling away
 * from the end, and `onScroll` is the one place that decides that.
 *
 * It used to be `pinned.value = force || atBottom()`, and the difference is the whole bug the
 * reporter kept seeing. One of the callers is a **picture finishing loading** (`MessageBody` emits
 * `shown` from an image's `load`), and a picture that has just loaded is a picture that has just made
 * the transcript several hundred pixels taller — so `atBottom()` at that instant is *false*, and the
 * event whose entire purpose was to restore the end was the event that gave it up. Nothing afterwards
 * could put it back: the reel's observer only re-pins something still pinned. Measured on a room with
 * one 1400×900 screenshot in it: 733px short of the newest message, and it stayed there for as long
 * as the room was open.
 */
async function stickToBottom(force = false): Promise<void> {
    if (force || (atBottom() && atNewest.value)) {
        pinned.value = true;
    }
    await nextTick();
    if (pinned.value) {
        toBottom();
    }
}

/**
 * A reaction put on the **newest** message keeps the room at its end, so the chip it adds is seen.
 *
 * The chip arrives seconds later, when the mirror has read the reaction back, and grows the last row
 * below the fold. Opening the palette is a press inside the transcript, which counts as the reader
 * being present, so a scroll during it could give up the pin. The reader then saw nothing change.
 * Reacting to the last thing said means looking at the end, so the pin is taken back here.
 */
function reactedTo(containerId: string): void {
    const last = transcript.value.at(-1);
    if (last && last.container.id === containerId && atNewest.value) {
        void stickToBottom(true);
    }
}

/**
 * The transcript's height, watched.
 *
 * On the **reel** rather than on the scroller: a `ResizeObserver` reports an element's own box, and
 * the scroller's box is the pane — it does not change when a picture inside it doubles in height. The
 * reel is the one element that wraps everything in the log, so its box *is* the content's height.
 */
const reel = useTemplateRef<HTMLElement>("reel");

onMounted(() => {
    const element = reel.value;
    if (!element) {
        return;
    }
    let seen = element.getBoundingClientRect().height;
    const observer = new ResizeObserver((entries) => {
        const height = entries[0]?.contentRect.height ?? seen;
        if (height === seen) {
            return;
        }
        seen = height;
        if (pinned.value) {
            toBottom();
        } else {
            holdAnchor();
        }
    });
    observer.observe(element);
    onBeforeUnmount(() => observer.disconnect());
});

/**
 * **The window onto the transcript changing size**, which the reel cannot see.
 *
 * A pane split, the thread panel opening beside the room, the composer growing under a long paste, a
 * tab that was hidden being shown: the content is the same height and the box looking at it is not,
 * so the reel's observer stays silent and a pinned room is left short of its end by the difference.
 */
onMounted(() => {
    const element = log.value;
    if (!element) {
        return;
    }
    const observer = new ResizeObserver(() => {
        // The pane moved around rows that stayed put on the screen: the phone's bars, with the shell
        // having already kept the reader's place (see `unmovedOnScreen`). Not pinned, there is nothing
        // left to hold. Pinned, but in the middle of the reader's own scroll, the end is no longer what
        // they are looking at — snapping to it threw the transcript against the finger by the height
        // of both bars as soon as a scroll up from the end brought them back.
        if (unmovedOnScreen() && (!pinned.value || readerIsScrolling())) {
            anchor = captureAnchor();
            return;
        }
        if (pinned.value) {
            toBottom();
        } else {
            holdAnchor();
        }
    });
    observer.observe(element);
    onBeforeUnmount(() => observer.disconnect());
});

/**
 * Opening this room: what we have, immediately — then, if this room has never been read, what the
 * server has.
 *
 * Adding an account mirrors no messages (see `mirror.ts`), so the first opening of a room is the
 * request that fetches it. That request goes over the internet to somebody else's server, and it used
 * to be *in front of* the first paint: opening a channel meant waiting on RocketChat before seeing a
 * single line, including the lines already sitting in our own database. Now the mirror's copy is drawn
 * first and the fetch lands underneath it.
 */
async function opened(): Promise<void> {
    const opening = roomId.value;
    await load();
    await stickToBottom(true);
    if (room.value && !readRoom(room.value).lastSync) {
        // Said out loud for as long as it lasts — the fetch *and* the read-back that follows it, since
        // between the two the transcript is still empty and the reader is still waiting.
        fetchingRoom.value = opening;
        try {
            await pull();
            await load();
            await stickToBottom(true);
        } catch (error) {
            failure.value = error instanceof Error ? error.message : String(error);
            return;
        } finally {
            // Only if it is still ours: a room left while its first page was in flight has already
            // handed this over to the room that replaced it.
            if (fetchingRoom.value === opening) {
                fetchingRoom.value = undefined;
            }
        }
    }
    await fillTheView();
}

watch(
    () => transcript.value.at(-1)?.container.id,
    () => void stickToBottom()
);
watch(roomId, () => {
    loading.value = true;
    messages.value = [];
    bodies.value = new Map();
    bodiesFailed.value = false;
    bodyFailures = 0;
    clearTimeout(bodyRetry);
    // A room opens on its newest message, whatever the reader was doing in the one being left.
    pinned.value = true;
    readerAt = 0;
    anchor = undefined;
    settling.value = new Set();
    topDrawn.value = undefined;
    opening = undefined;
    // A refusal belongs to the room it was refused for: the rail shows one room after another
    // through this same component, and a shared account among them is the normal case.
    markRefused = false;
    void opened();
});

onMounted(() => {
    void opened();

    /*
     * What the mirror writes, taken one container at a time.
     *
     * **A message is spliced, not reloaded**, and that is the difference between a message arriving
     * and the pane re-reading the room to find it. The room this was reported on holds 8,281 of them,
     * and every single incoming message cost forty-two requests and a full re-sort before anything
     * changed on screen; a message that had been discarded from the window never appeared at all.
     *
     * The room's own row still goes through `reloadSoon`, because a burst of message creations is
     * also a burst of changes to the room — and because what it carries is the unread count and the
     * editing policy, where one read for the burst is exactly right.
     */
    const stop = props.ctx.containers.onChanged((event) => {
        if (peopleFolder.value && event.parentId === peopleFolder.value) {
            peopleChanged();
            return;
        }
        if (event.change === "content") {
            bodyChanged(event.containerId);
            return;
        }
        if (event.parentId === roomId.value) {
            // An import is rewriting the room, a message at a time; it is read again once it is done.
            if (importRun.value) {
                return;
            }
            if (event.change === "created") {
                arrivalsMayBeAnImport();
            }
            if (event.change === "deleted") {
                // Before anything else, so a draft listing still in flight cannot adopt it afterwards.
                outgoingGone(event.containerId);
                if (isOutgoing(roomId.value, event.containerId)) {
                    handOver(event.containerId);
                    return;
                }
                messages.value = messages.value.filter((row) => row.container.id !== event.containerId);
                return;
            }
            const absorbing = absorbChange(event.containerId).finally(() => changesInFlight.delete(absorbing));
            changesInFlight.add(absorbing);
            return;
        }
        // The **server** container as well as the room: it is where the mirror writes the editing
        // policy, and an open conversation that never re-read it went on offering Edit for hours
        // after an administrator turned editing off. Measured: the menu still offered it four seconds
        // after `Message_AllowEditing` went false and the mirror had written the change.
        if (event.containerId !== roomId.value && event.containerId !== server.value?.id) {
            return;
        }
        reloadSoon();
    });
    props.ctx.onDispose(stop);
});

/* --- what may be done to a message ------------------------------------------------------------- */

/**
 * The right-click menu on a message.
 *
 * **The editor's own menu, not a new one.** The box at the bottom of this room *is* that editor, and a
 * right-click three centimetres above it that opened a differently-shaped popup would read as two
 * products stitched together. It is also the only menu whose stylesheet is already inside this shadow
 * root, and the only one that has already been through the `composedPath` dismissal problem every menu
 * inside a shadow root has to solve (`editor-document/editor/menu.ts`).
 *
 * **Edit is the point of it.** ↑ in an empty box corrects the last thing you said, which is the fast
 * path and the wrong one for a message four lines up — that is what this is for, and it is why the item
 * is only on your own messages. When the server's window has closed it stays and is greyed: "yours, but
 * not any more" is worth saying, and an item that comes and goes is an item nobody can look for.
 */
const view = useTemplateRef<HTMLElement>("view");

/**
 * The transcript's scrolling box.
 *
 * Not an element this component writes: the transcript is a `ScrollArea` (CLAUDE.md §3) and reka puts
 * the box that actually scrolls one level inside it. Everything below — sticking to the bottom,
 * telling a shrink from a drag, restoring the offset after a page of history is prepended — reads and
 * writes `scrollTop` on this, exactly as it did when it was a `<div>` with `overflow-y: auto`.
 *
 * A `computed` rather than a `ref`, because the viewport is reka's element and there is nothing for a
 * template `ref` to attach to. It is scoped to `[data-slot=chat-log]` so it cannot find the thread
 * panel's viewport instead, which is a second `ScrollArea` inside the same root.
 */
const log = computed(
    () => view.value?.querySelector<HTMLElement>("[data-slot=chat-log] > [data-slot=scroll-area-viewport]") ?? undefined
);

function openMessageMenu(
    entry: Entry,
    at: {
        x: number;
        y: number;
        above?: number;
        onClose?: () => void;
        touch?: boolean;
        reactions?: SheetReactions;
    },
    where: "room" | "thread"
): void {
    const root = view.value;
    if (!root) {
        return;
    }
    // The box beside the message that was clicked: in the thread panel that is the thread's own.
    const box = where === "thread" ? threadComposer.value : composer.value;
    const mine = isMine(entry.info, self.value, selfId.value);
    const items: MenuItem[] = [];
    if (mine) {
        items.push({
            label: "Edit",
            icon: "pencil",
            // The clock is read here, at the click, for the same reason `correctable` is a function:
            // the window closes while the room is open, and an item decided earlier lies about now.
            disabled:
                props.ctx.permission.value === "view" ||
                !editable(entry.info, policy.value, self.value, Date.now(), selfId.value),
            run: () => void box?.startCorrection(entry.container.id)
        });
    }
    items.push({ label: "Quote", icon: "quote", run: () => void quote(entry.container, where) });
    if (where === "room") {
        items.push({
            label: entry.info.replyCount > 0 ? "Open the thread" : "Reply in a thread",
            icon: "message",
            run: () => void openThread(entry.container)
        });
        // A thread and a discussion are the two ways a tangent leaves a message, and they are next to
        // each other here because that is the choice being made: stay in this room, or take it out of
        // it. RocketChat refuses the second inside a discussion, so it is not offered there.
        if (canDiscuss.value) {
            items.push({
                label: "Start a discussion",
                icon: "messages-square",
                run: () => startDiscussion(entry)
            });
        }
    }
    // To another room on this server, as RocketChat's own "Forward message" does. Not for a row that
    // has no upstream id yet: there is nothing for the quote to point at until it has been posted. Nor
    // before the server has said what it calls itself, without which the quote posts as a bare link.
    if (entry.info.messageId && siteUrl.value) {
        items.push({ label: "Forward", icon: "forward", run: () => startForward(entry) });
    }
    items.push({ label: "Copy the text", icon: "copy", run: () => void copyText(entry.container) });
    /**
     * A finger gets the same actions from the bottom edge instead (`MessageSheet`). A menu at the
     * point where it was touched is under the hand that opened it, is sized for a mouse, and — on the
     * last message in a room, which is the one anybody acts on — opens over the composer. The sheet
     * is the shape a phone uses for exactly this, and it is the same `items` either way.
     */
    if (at.touch) {
        sheet.value = {
            items,
            title: speakerName(entry.info) || "Message",
            reactions: at.reactions,
            onClose: at.onClose
        };
        return;
    }
    // `above` and `onClose` come from the ⋯ button and not from a right-click: a menu opened at the
    // pointer has nothing at that point to keep clear of, and no bar waiting to be told it has gone.
    openMenu(root, at.x, at.y, items, { above: at.above, onClose: at.onClose });
}

/** The actions a long press opened, while they are up. See `MessageSheet`. */
const sheet = ref<
    | {
          items: MenuItem[];
          title: string;
          reactions?: SheetReactions;
          onClose?: () => void;
      }
    | undefined
>();

function closeSheet(): void {
    sheet.value?.onClose?.();
    sheet.value = undefined;
}

/**
 * The message's markdown, on the clipboard.
 *
 * What is copied is the text the mirror stored rather than the rendered HTML: this is "give me what
 * they said", and pasting it into a document should be the words and not a piece of somebody's
 * transcript.
 */
async function copyText(container: Container): Promise<void> {
    const body = bodyOf(container);
    if (!body) {
        return;
    }
    if (!(await writeToClipboard(body))) {
        // The one failure worth a word: a browser that refuses the clipboard leaves no other sign.
        props.ctx.ui.toast("The clipboard would not take it", { kind: "error" });
    }
}

/**
 * Dropping a container **on the room**, rather than into the box at the bottom of it.
 *
 * The transcript is nearly all of what a chat window is, and it was the one part that refused a
 * drag: only the composer accepted one, and only after somebody had clicked into it and turned it
 * into an editor. So "put this diagram in my message" — a drag from the sidebar onto the conversation
 * — did nothing, twice over, and there was no way to find out why.
 *
 * Anywhere over the room now means the message being written; anywhere over the thread panel means
 * the reply. Two targets rather than one because they are two messages, and which one somebody meant
 * is exactly what the pointer says.
 */
interface ComposerBox {
    accept(containerId: string, mode: "embed" | "link", options?: AppendEmbedOptions): Promise<void>;
    acceptFiles(files: File[]): Promise<void>;
    startCorrection(containerId: string): Promise<void>;
    focus(): Promise<void>;
    take(draftId: string): Promise<void>;
}
const composer = useTemplateRef<ComposerBox>("composer");
const threadComposer = useTemplateRef<ComposerBox>("threadComposer");
function overDrop(event: DragEvent): void {
    // The room's target is the whole view and the thread panel sits inside it, so the panel — which
    // is the inner element and therefore first — has already answered by the time this runs there.
    // Files from the desktop as well as containers from the sidebar: both used to be taken only by
    // the editor at the bottom, and only once somebody had clicked it into one.
    const files = isFileDrag(event);
    if (event.defaultPrevented || (!files && !isContainerDrag(event)) || props.ctx.permission.value === "view") {
        return;
    }
    // Both halves matter: `preventDefault` is what makes this a drop target at all, and the effect is
    // what draws the badge saying which of the two things shift is about to do. Nothing else is
    // drawn: the pointer carries the badge, and the pane not offering to split is the rest of the
    // answer — a dashed panel over half the window to say "you may let go here" is a lot of furniture
    // for a fact the cursor already carries.
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = !files && event.shiftKey ? "link" : "copy";
    }
}

async function onDrop(event: DragEvent, where: "room" | "thread"): Promise<void> {
    if (event.defaultPrevented) {
        return;
    }
    // The side panel listing threads has no reply box until one is opened; the room's message then.
    const target = where === "thread" ? (threadComposer.value ?? composer.value) : composer.value;
    if (isFileDrag(event)) {
        // Read now: `dataTransfer` is unreadable once this handler has returned.
        const files = [...(event.dataTransfer?.files ?? [])];
        event.preventDefault();
        await target?.acceptFiles(files);
        return;
    }
    const dropped = containerFromDrag(event);
    if (!dropped) {
        return;
    }
    event.preventDefault();
    await target?.accept(dropped.containerId, dropped.mode);
}

/**
 * The same insertion, for `ChatView` — the room list beside a conversation is part of the same pane,
 * and a drag that ends there means the message being written in the room that is open.
 */
defineExpose({
    async accept(containerId: string, mode: "embed" | "link"): Promise<void> {
        await composer.value?.accept(containerId, mode);
    },
    async acceptFiles(files: File[]): Promise<void> {
        await composer.value?.acceptFiles(files);
    },
    /** For `ChatView`, which owns the room list and therefore has to select the room first. */
    revealMessage,
    /** For `ChatView` as well: a room picked in the rail is a room somebody is about to write in. */
    async focusComposer(): Promise<void> {
        await composer.value?.focus();
    }
});
</script>

<template>
    <!-- `relative` is load-bearing: the right-click menu is positioned inside this element, and this
         is the one box that contains both the transcript and the thread panel without being a
         scroller — a menu opened inside either of those would be clipped by it.
         `data-chat-room` is how a message embedded anywhere in here — a quote, the thread, the
         composer — learns it is being read in its own room (`MessageView`). -->
    <div
        ref="view"
        class="chat-conversation relative flex h-full min-h-0 min-w-0 flex-col text-[0.875rem] text-foreground"
        :style="composerCeiling"
        data-slot="chat-conversation"
        :data-chat-room="roomId"
        @dragover="overDrop"
        @drop="onDrop($event, 'room')"
    >
        <header
            v-if="showHeader"
            class="flex flex-none items-center gap-2 border-b border-border pr-4 [block-size:var(--chat-head)]"
            :class="backLabel ? 'pl-1' : 'pl-4'"
        >
            <Button
                v-if="backLabel"
                class="size-8 flex-none text-muted-foreground"
                variant="ghost"
                size="icon"
                type="button"
                :aria-label="`Back to ${backLabel}`"
                :data-tip="`Back to ${backLabel}`"
                data-testid="chat-room-back"
                @click="emit('back')"
            >
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                    <path
                        d="M19 12H5m7-7-7 7 7 7"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                    />
                </svg>
            </Button>
            <!-- The name and the topic share a baseline; the group of them is centred in a bar whose
                 height is the rail's (`--chat-head`). Two alignments, so two boxes. -->
            <div class="flex min-w-0 flex-1 items-baseline gap-2">
                <h1 class="flex items-baseline gap-[0.3rem] text-[1rem] font-semibold">
                    <!--
                        In a discussion the mark in front of the name is the way **up**.

                        It said ↳ — "this hangs off something" — and left the reader to find the
                        something in the rail. It is the same fact either way, and one of the two
                        forms can be pressed. The glyph is a corner arrow rather than the hook for
                        that reason: a hook points at where you are, an arrow points at where it goes.

                        Only when the room it names is actually here. A parent the mirror has not
                        listed, or one this account has left, keeps the mark it always had rather
                        than becoming a button that goes nowhere.

                        `self-center`: this row is baseline-aligned for the text in it, and a button
                        whose only content is an SVG has no baseline worth aligning to.
                    -->
                    <Button
                        v-if="parentRoom"
                        class="-ml-1 size-6 flex-none self-center text-muted-foreground"
                        variant="ghost"
                        size="icon"
                        type="button"
                        :aria-label="`Back to ${parentRoom.title}`"
                        :data-tip="parentRoom.title"
                        data-testid="chat-parent-room"
                        @click="goToRoom(parentRoom)"
                    >
                        <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
                            <path
                                d="M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="2"
                                stroke-linecap="round"
                                stroke-linejoin="round"
                            />
                        </svg>
                    </Button>
                    <RoomMark
                        v-else
                        class="text-muted-foreground"
                        :kind="info?.kind ?? 'c'"
                        :discussion="Boolean(info?.parentRoomId)"
                    />
                    {{ room?.title ?? "" }}
                </h1>
                <p v-if="info?.topic" class="min-w-0 flex-1 truncate text-[0.8125rem] text-muted-foreground">
                    {{ info.topic }}
                </p>
            </div>

            <!-- One group, so the strip's controls sit together at the right edge — and with no gap
                 inside it, like the rail's, because an icon button already carries its own padding
                 and a gap on top of that reads as two unrelated controls. They used to carry
                 `ml-auto` each, which spaced them across the bar the moment there were two. -->
            <div class="ml-auto flex flex-none items-center">
                <!-- The threads panel. In every room, because any room can have a thread. It carried
                     a count for a while and does not any more: a number on a button is a thing to
                     read on a strip nobody is reading, and what is in here is one click away. -->
                <Button
                    class="size-8 text-muted-foreground data-[open]:bg-secondary data-[open]:text-secondary-foreground"
                    variant="ghost"
                    size="icon"
                    type="button"
                    :data-open="(panelShowing && showing === 'threads') || undefined"
                    :aria-pressed="panelShowing && showing === 'threads'"
                    aria-label="Threads"
                    data-tip="Threads"
                    data-testid="chat-threads-button"
                    @click="togglePanel('threads')"
                >
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                        <path
                            d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                </Button>

                <!-- The discussions panel, where there can be one: RocketChat has no discussion under
                     a discussion, so inside one there is nothing here to open. -->
                <Button
                    v-if="showsDiscussions"
                    class="size-8 text-muted-foreground data-[open]:bg-secondary data-[open]:text-secondary-foreground"
                    variant="ghost"
                    size="icon"
                    type="button"
                    :data-open="(panelShowing && showing === 'discussions') || undefined"
                    :aria-pressed="panelShowing && showing === 'discussions'"
                    aria-label="Discussions"
                    data-tip="Discussions"
                    data-testid="chat-discussions-button"
                    @click="togglePanel('discussions')"
                >
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                        <path
                            d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                        <path
                            d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                </Button>

                <!-- Making one is not here. It lives beside the discussions list's own search box,
                     which is where somebody looking at the discussions already is; a second copy of
                     it three centimetres away was two buttons for one thing. The fast path from a
                     particular message is the right-click menu. -->

                <Button
                    class="size-8 text-muted-foreground"
                    variant="ghost"
                    size="icon"
                    type="button"
                    :disabled="refreshing"
                    :data-busy="refreshing || undefined"
                    aria-label="Check for new messages now"
                    data-tip="Check now"
                    @click="refresh"
                >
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
            </div>
        </header>

        <div class="relative flex min-h-0 flex-1">
            <div
                class="relative flex min-h-0 min-w-0 flex-1 flex-col"
                :inert="(panelShowing && panelCovers) || undefined"
            >
                <!-- The transcript and what floats over it, in a box of their own.
                     The jump-to-the-present button is positioned against *this* rather than against
                     the pane, and it has to be: anchored to the pane it sits over the composer, and a
                     later sibling paints above an earlier one — so the button was visible, hoverable
                     and unclickable, with the composer's "Write a message…" swallowing the press. -->
                <div class="relative flex min-h-0 min-w-0 flex-1 flex-col">
                    <!-- The reader's own input is listened for on the whole scroll area, scrollbar
                     included, because it — and not the scroll event — is what gives up the pin. -->
                    <!-- An import running on the server (ADR 0179): said once, here, instead of being
                     drawn a message at a time. -->
                    <div
                        v-if="importRun"
                        class="flex items-center gap-2 bg-muted/60 px-4 py-1.5 text-[0.75rem] text-muted-foreground"
                        data-slot="chat-importing"
                        role="status"
                    >
                        <span class="min-w-0 flex-1 truncate select-none">{{ importLine }}</span>
                        <Button
                            v-if="importRun.phase === 'reading'"
                            variant="ghost"
                            size="sm"
                            class="h-6 text-[0.75rem]"
                            @click="stopImport()"
                        >
                            Stop
                        </Button>
                    </div>
                    <ScrollArea
                        class="min-h-0 flex-1"
                        data-slot="chat-log"
                        @scroll.capture="onScroll"
                        @wheel.capture.passive="onWheel"
                        @touchstart.capture.passive="onTouchStart"
                        @touchmove.capture.passive="onTouchMove"
                        @keydown.capture="onKeydown"
                        @pointerdown.capture="noteReader"
                    >
                        <!-- One element around everything in the scroller, so that its height can be
                         watched: a `ResizeObserver` on the scroller itself would report the pane,
                         which does not change when an embed inside it finishes mounting. -->
                        <div ref="reel" class="px-4 pt-3 pb-4">
                            <p v-if="failure" class="mt-[0.4rem] px-4 text-destructive">{{ failure }}</p>
                            <!-- Nothing here while the page is read: the pill over the transcript says it
                             (`waitShown`), once, for this wait and the settling after it. -->
                            <template v-else-if="loading" />
                            <!-- Said plainly, and before the empty state rather than instead of it: a room
                             being read for the first time has nothing on screen for as long as
                             RocketChat takes, and "nothing has been said in here" is a claim about the
                             room rather than about us. The wiki says the same thing in the same words
                             when a page is being fetched, because it is the same moment. -->
                            <p v-else-if="fetching" class="mt-[0.4rem] px-4 text-muted-foreground">
                                Fetching this conversation from RocketChat…
                            </p>
                            <p v-else-if="transcript.length === 0" class="mt-[0.4rem] px-4 text-muted-foreground">
                                Nothing has been said in here yet.
                            </p>

                            <!-- The top of what is loaded. Reaching it is the request for the page above,
                         so there is nothing to press for *that*. What there can be something to press
                         for is the other end of it: the top of what was **imported** is not the top of
                         the room, and since ADR 0069 reaching past it is a re-import rather than a
                         page — an explicit act, because it re-reads somebody else's server. Scrolling
                         is not consent to read a company's RocketChat back to 2017. -->
                            <p
                                v-else-if="!hasOlder && reachedStart"
                                class="mt-1 mb-3 flex justify-center text-[0.75rem] text-muted-foreground opacity-70"
                            >
                                <span class="select-none">The beginning of the conversation</span>
                            </p>
                            <p
                                v-else-if="!hasOlder"
                                class="mt-1 mb-3 flex flex-col items-center gap-1 text-[0.75rem] text-muted-foreground"
                            >
                                <span class="select-none">This is as far back as was imported.</span>
                                <Button
                                    variant="outline"
                                    size="sm"
                                    :disabled="importing || importRun !== undefined"
                                    class="h-7 text-[0.75rem]"
                                    @click="importWholeRoom()"
                                >
                                    {{ importing ? "Importing…" : "Import the whole history" }}
                                </Button>
                            </p>

                            <!-- One list for messages and what is being sent, so a sent draft's row becomes its
                             message rather than being replaced by it (`sentAs`, ADR 0025). -->
                            <template v-for="entry in drawn" :key="entry.key">
                                <p
                                    v-if="entry.day"
                                    class="chat-day mt-4 mb-2 flex items-center gap-3 text-[0.75rem] text-muted-foreground"
                                    :class="{ invisible: settling.has(entry.container.id) }"
                                >
                                    <span>{{ entry.day }}</span>
                                </p>
                                <MessageRow
                                    :ctx="ctx"
                                    :container="entry.container"
                                    :info="entry.sent ? entry.info : shownInfo(entry)"
                                    :body="entry.sent ? entry.sent.body : shownBody(entry)"
                                    :run="entry.run && !entry.day"
                                    :avatars="avatars"
                                    :people="people"
                                    :server-id="server?.id ?? ''"
                                    :self="self"
                                    :pending="entry.sent && outgoingState(entry.sent)"
                                    :active="!entry.sent && entry.container.id === threadOf"
                                    :correcting="!entry.sent && entry.container.id === correctingId"
                                    :flash="!entry.sent && entry.container.id === landedOn"
                                    :can-edit="!entry.sent && canEdit(entry)"
                                    :class="{ invisible: settling.has(entry.container.id) }"
                                    :data-settling="settling.has(entry.container.id) || undefined"
                                    @person="card = $event"
                                    @open-thread="openThread"
                                    @shown="stickToBottom()"
                                    @reacted="reactedTo(entry.container.id)"
                                    @menu="!entry.sent && openMessageMenu(entry, $event, 'room')"
                                    @quote="quote($event, 'room')"
                                    @jump="jumpTo"
                                    @edit="composer?.startCorrection($event.id)"
                                    @retry="entry.sent && retryOutgoing(entry.sent)"
                                    @take-back="entry.sent && editOutgoing(entry.sent)"
                                    @discard="entry.sent && discardOutgoing(entry.sent)"
                                />
                            </template>
                            <!-- Under the transcript and not instead of it: what was read is still worth
                             reading, and the rest is being asked for again. -->
                            <p
                                v-if="bodiesFailed && transcript.length > 0"
                                class="mt-2 px-4 text-[0.75rem] text-destructive"
                            >
                                Some messages could not be read. Trying again…
                            </p>
                        </div>
                    </ScrollArea>

                    <!-- The way back to the present (ADR 0179).
                     A bounded window means scrolling down does not always reach the newest message:
                     once rows have been dropped off the bottom there is nothing below to scroll to.
                     So there has to be a way back that is not scrolling, and it has to be visible
                     exactly when the window has left the present — otherwise a transcript that has
                     quietly stopped following the room still looks like one that is. -->
                    <!-- A page on its way, said over the edge it is arriving at rather than in the
                     transcript: a line inserted at the top of the reel moved everything under the
                     reader by its own height, twice per page. The same place says "Loading…" while a
                     room's first page is drawn but not yet shown (`settling`). -->
                    <div
                        v-if="(paging && transcript.length > 0 && !waiting) || waitShown"
                        class="pointer-events-none absolute inset-x-0 flex justify-center"
                        :class="paging && pagingEnd === 'newer' && !waiting ? 'bottom-11' : 'top-2'"
                        data-testid="chat-paging"
                    >
                        <span
                            class="rounded-full border border-border bg-popover px-3 py-[0.2rem] text-[0.75rem] text-muted-foreground shadow-sm select-none"
                        >
                            {{
                                waiting
                                    ? "Loading…"
                                    : pagingEnd === "older"
                                      ? "Loading earlier messages…"
                                      : "Loading later messages…"
                            }}
                        </span>
                    </div>

                    <div v-if="hasNewer" class="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
                        <Button
                            variant="secondary"
                            size="sm"
                            class="pointer-events-auto h-7 gap-1 rounded-full shadow-md"
                            @click="toPresent()"
                        >
                            Jump to the present
                        </Button>
                    </div>
                </div>

                <Composer
                    ref="composer"
                    :ctx="ctx"
                    :room-id="roomId"
                    :correctable="correctable"
                    :site-url="siteUrl"
                    :uploads="uploads"
                    :commands="commands"
                    :mentionable="mentionable"
                    @sent="stickToBottom(true)"
                    @edited="stickToBottom()"
                    @correcting="correctingId = $event"
                />
            </div>

            <!-- The panel's edge, which is also the handle that moves it. The rail's splitter in
                 `ChatView`, on the other side of the pane: same hairline, same hit strip, same
                 highlight — a third look for the same gesture on one screen is what a reader
                 notices. -->
            <div
                v-if="panelShowing && !panelCovers"
                class="note-resizer"
                :data-dragging="threadDragging || undefined"
                role="separator"
                aria-orientation="vertical"
                :aria-valuenow="Math.round(threadPx)"
                aria-label="Resize the thread panel"
                tabindex="0"
                @pointerdown="startThreadResize"
                @keydown.left.prevent="nudgeThread(THREAD_STEP)"
                @keydown.right.prevent="nudgeThread(-THREAD_STEP)"
            ></div>

            <!--
                The side panel, which has two pages.

                Its front page is the list of everything going on in this room that is not the
                transcript; a thread is the subpage, reached from a row here or straight from a
                message, and left again by the arrow in the corner. One `<aside>` for both, because
                they are one column with one width and one edge — a second panel would be a second
                thing to resize and a second thing to close.
            -->
            <aside
                v-if="panelShowing"
                :class="
                    panelCovers
                        ? 'absolute inset-0 z-20 flex min-h-0 flex-col bg-background'
                        : 'relative flex min-h-0 flex-none flex-col'
                "
                :style="panelCovers ? undefined : { flexBasis: `${threadPx}px` }"
                :data-covers="panelCovers || undefined"
                :aria-label="threadParent ? 'Thread' : 'Threads and discussions'"
                data-testid="chat-side-panel"
                @dragover="overDrop"
                @drop="onDrop($event, 'thread')"
            >
                <header
                    class="flex flex-none items-center gap-1 border-b border-border pr-2 pl-2 font-semibold [block-size:var(--chat-head)]"
                >
                    <!-- Top left, where a back arrow lives in everything that has one. It goes back to
                         the list and leaves the panel standing; the cross beside it closes both. -->
                    <Button
                        v-if="threadParent"
                        class="size-8 flex-none text-muted-foreground"
                        variant="ghost"
                        size="icon"
                        type="button"
                        aria-label="Back to the list of threads"
                        data-tip="Back to threads"
                        data-testid="chat-thread-back"
                        @click="backToList"
                    >
                        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                            <path
                                d="M19 12H5m7-7-7 7 7 7"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="2"
                                stroke-linecap="round"
                                stroke-linejoin="round"
                            />
                        </svg>
                    </Button>
                    <span class="min-w-0 flex-1 truncate" :class="!threadParent && 'pl-[0.35rem]'">{{
                        threadParent ? "Thread" : showing === "discussions" ? "Discussions" : "Threads"
                    }}</span>
                    <Button
                        class="size-8 flex-none text-muted-foreground"
                        variant="ghost"
                        size="icon"
                        type="button"
                        aria-label="Close the panel"
                        data-tip="Close the panel"
                        data-testid="chat-panel-close"
                        @click="closePanel"
                    >
                        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                            <path
                                d="M18 6 6 18M6 6l12 12"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="2"
                                stroke-linecap="round"
                            />
                        </svg>
                    </Button>
                </header>

                <!-- The threads list. `reachedStart` is what makes it complete: the threads it can
                     find are the ones in the history that has been mirrored. -->
                <ThreadList
                    v-if="!threadParent && showing === 'threads'"
                    v-model:filter="threadFilter"
                    :ctx="ctx"
                    :threads="threads"
                    :avatars="avatars"
                    :server-id="server?.id ?? ''"
                    :complete="reachedStart"
                    @open="openThread"
                />

                <!-- And the discussions list, which is a list of rooms and shares nothing with it. -->
                <DiscussionList
                    v-else-if="!threadParent"
                    v-model:filter="discussionFilter"
                    :discussions="discussionRows"
                    :can-create="canDiscuss"
                    @open="goToRoom"
                    @create="startDiscussion()"
                />

                <template v-else>
                    <ScrollArea class="min-h-0 flex-1">
                        <div class="px-[0.6rem] py-2">
                            <MessageRow
                                :ctx="ctx"
                                :container="threadParent.container"
                                :info="shownInfo(threadParent)"
                                :body="shownBody(threadParent)"
                                :run="false"
                                :avatars="avatars"
                                :people="people"
                                :server-id="server?.id ?? ''"
                                :self="self"
                                :correcting="threadParent.container.id === correctingId"
                                :flash="threadParent.container.id === landedOn"
                                :can-edit="canEdit({ ...threadParent, run: false, day: '' })"
                                @person="card = $event"
                                @menu="openMessageMenu({ ...threadParent, run: false, day: '' }, $event, 'thread')"
                                @quote="quote($event, 'thread')"
                                @jump="jumpTo"
                                @edit="threadComposer?.startCorrection($event.id)"
                            />
                            <template v-for="reply in drawnThread" :key="reply.key">
                                <p
                                    v-if="reply.day"
                                    class="chat-day mt-4 mb-2 flex items-center gap-3 text-[0.75rem] text-muted-foreground"
                                >
                                    <span>{{ reply.day }}</span>
                                </p>
                                <MessageRow
                                    :ctx="ctx"
                                    :container="reply.container"
                                    :info="reply.sent ? reply.info : shownInfo(reply)"
                                    :body="reply.sent ? reply.sent.body : shownBody(reply)"
                                    :run="reply.run && !reply.day"
                                    :avatars="avatars"
                                    :people="people"
                                    :server-id="server?.id ?? ''"
                                    :self="self"
                                    :pending="reply.sent && outgoingState(reply.sent)"
                                    :correcting="!reply.sent && reply.container.id === correctingId"
                                    :flash="!reply.sent && reply.container.id === landedOn"
                                    :can-edit="!reply.sent && canEdit(reply)"
                                    @person="card = $event"
                                    @menu="!reply.sent && openMessageMenu(reply, $event, 'thread')"
                                    @quote="quote($event, 'thread')"
                                    @jump="jumpTo"
                                    @edit="threadComposer?.startCorrection($event.id)"
                                    @retry="reply.sent && retryOutgoing(reply.sent)"
                                    @take-back="reply.sent && editOutgoing(reply.sent)"
                                    @discard="reply.sent && discardOutgoing(reply.sent)"
                                />
                            </template>
                        </div>
                    </ScrollArea>
                    <Composer
                        ref="threadComposer"
                        :ctx="ctx"
                        :room-id="roomId"
                        :thread-id="threadParent.info.messageId"
                        :correctable="threadCorrectable"
                        :site-url="siteUrl"
                        :uploads="uploads"
                        :commands="commands"
                        :mentionable="mentionable"
                        placeholder="Reply in this thread…"
                        @correcting="correctingId = $event"
                    />
                </template>
            </aside>
        </div>

        <!-- An app's form, held by a draft in this room (ADR 0231). -->
        <CommandForm v-if="formDraftId" v-model:open="formOpen" :ctx="ctx" :room-id="roomId" :draft-id="formDraftId" />

        <!-- Who that is, beside where it was asked. One at a time, in front of everything. -->
        <PersonCard
            v-if="card"
            :ctx="ctx"
            :container-id="card.containerId"
            :anchor="card.anchor"
            @close="card = undefined"
        />

        <NewDiscussionDialog
            v-if="room && server"
            v-model:open="startingDiscussion"
            :ctx="ctx"
            :room-id="roomId"
            :room-title="room.title"
            :server-id="server.id"
            :from-message-id="discussionFrom?.messageId"
            :from-preview="discussionFrom?.preview"
            @created="discussionCreated"
        />

        <ForwardDialog
            v-if="server && forwarding"
            :open="true"
            :ctx="ctx"
            :server-id="server.id"
            :site-url="siteUrl"
            :message-id="forwarding.messageId"
            :preview="forwarding.preview"
            :author="forwarding.author"
            :self="self"
            @update:open="!$event && (forwarding = undefined)"
        />

        <!--
            What a long press on a message opens (`MessageRow.onPointerDown`). Last in the view, so it
            is over the transcript and the composer without either needing a stacking context.
        -->
        <MessageSheet
            v-if="sheet"
            :open="true"
            :items="sheet.items"
            :title="sheet.title"
            :reactions="sheet.reactions"
            @update:open="!$event && closeSheet()"
        />
    </div>
</template>

<style scoped>
/*
 * The rules either side of a date, which are pseudo-elements and so cannot be a class list.
 *
 * Scoped, and in the file that draws the date: nothing outside this component has a `.chat-day`, and a
 * two-line rule sitting in the plugin's stylesheet is two lines nobody reads next to the markup they
 * describe. A scoped block reaches this because the element is in *this* template — the same would not
 * work for the markdown rules in `style.css`, which are `v-html` output and get no scope id.
 */
.chat-day::before,
.chat-day::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--border);
}
</style>
