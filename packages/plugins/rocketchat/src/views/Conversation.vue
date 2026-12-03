<script setup lang="ts">
import CheckNowButton from "../components/CheckNowButton.vue";
import Composer from "../components/Composer.vue";
import { Glyph } from "@note/ui/glyph";
import { ScrollArea } from "@note/ui/scroll-area";
import { registerNavigator } from "../lib/navigators";
import MessageRow from "../components/MessageRow.vue";
import { provideCustomEmoji } from "../lib/custom-emoji";
import DiscussionList from "../components/DiscussionList.vue";
import NewDiscussionDialog from "../components/NewDiscussionDialog.vue";
import ForwardDialog from "../components/ForwardDialog.vue";
import PersonCard from "../components/PersonCard.vue";
import CommandForm from "../components/CommandForm.vue";
import { useFormRequests } from "../lib/forms";
import { readCommands } from "../lib/commands";
import RoomMark from "../components/RoomMark.vue";
import ThreadList from "../components/ThreadList.vue";
import { discussionsOf, oneLine, threadsIn } from "../lib/threads";
import MessageSheet from "../components/MessageSheet.vue";
import {
    editable,
    readAvatars,
    readEditPolicy,
    readSelf,
    readSelfId,
    isMine,
    readRoom,
    speakerName
} from "../lib/config";
import { readSiteUrl, readUploadPolicy } from "../lib/config";
import { deliver, type Outgoing } from "../lib/outgoing";
import { drawnFrom, FIRST_DRAWN, transcriptRows, type End, type Stored } from "../lib/window";
import { Button } from "@note/ui/button";
import { useDropHighlight } from "@note/ui/lib/drop-highlight";
import { dropInto } from "../lib/drag";
import { isContainerDrag, isFileDrag, type Mentionable } from "@note/editor-document";
import { maybeContainer, traceOpen } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";
import { asEntries, type ComposerBox, type Entry, type RoomWindow } from "./conversation/model";
import { useSidePanel } from "./conversation/side-panel";
import { THREAD_STEP, usePaneLayout } from "./conversation/pane-layout";
import { offeredMentions, useServerParts } from "./conversation/server-parts";
import { useMessageTexts } from "./conversation/message-texts";
import { outgoingState, useOutgoingRows } from "./conversation/outgoing-rows";
import { useRowSettling } from "./conversation/row-settling";
import { useReaderScroll } from "./conversation/reader-scroll";
import { useWindowPaging } from "./conversation/window-paging";
import { useMessageJumps } from "./conversation/message-jumps";
import { useRoomImport } from "./conversation/room-import";
import { useRoomChanges } from "./conversation/room-changes";
import { useMessageMenu } from "./conversation/message-menu";

/**
 * One room: its transcript, its threads and the box you write in.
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
 *
 * The parts of it that are a concern of their own are in `conversation/`: the window's paging, the
 * reader's place, the rows' reveal, the texts, the sent drafts, the side panel, the jumps, the changes,
 * the import, the message menu and the server's people. This file wires them and draws them.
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

const room = shallowRef<Container>();
const server = shallowRef<Container>();
// The server's custom emoji (`custom-emoji.ts`), for every message, reaction, picker and the composer
// below this view: they come with the server container this view already holds.
provideCustomEmoji(props.ctx, server);
const messages = shallowRef<Stored[]>([]);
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

/** The room this is showing — the one handed down, or the container this view belongs to. */
const roomId = computed(() => props.roomId ?? props.ctx.containerId);

/**
 * **The oldest message drawn** — `undefined` when every message in the window is.
 *
 * A room opens on its newest messages rather than its whole first page (`drawFirstScreen`), and
 * the rest of the page is drawn above them straight afterwards (`drawTheRest`), a few at a time.
 * Measured at phone speed, drawing the fifty rows of a page was most of what opening a room cost:
 * each is a component, its markdown and its share of the layout, and the reader could see fifteen.
 *
 * The window is unchanged by this — it is still the page that was read, and everything that reads
 * `messages` sees all of it. Only the drawing lags.
 */
const topDrawn = shallowRef<string>();

/** The window and the refs about it, as every part of this view is handed them (`conversation/model.ts`). */
const win: RoomWindow = {
    ctx: props.ctx,
    roomId,
    messages,
    topDrawn,
    atNewest,
    atOldest,
    loading,
    failure,
    paging,
    pagingEnd
};

const {
    threadOf,
    panel,
    threadFilter,
    discussionFilter,
    threadParent,
    panelShowing,
    showing,
    togglePanel,
    backToList,
    closePanel
} = useSidePanel(props.ctx, props.roomId ?? props.ctx.containerId, messages);

/** The "new discussion" dialog, and the message it is being started from when it is being started from one. */
const startingDiscussion = ref(false);
const discussionFrom = ref<{ messageId: string; preview: string }>();

/** The message being forwarded (`ForwardDialog`), while the dialog for it is up. */
const forwarding = ref<{ messageId: string; preview: string; author: string }>();

const { threadDragging, threadPx, panelCovers, composerCeiling, startThreadResize, nudgeThread, observeView } =
    usePaneLayout(props.ctx);

const info = computed(() => (room.value ? readRoom(room.value) : undefined));
const avatars = computed(() => readAvatars(server.value));

const { people, siblings, peopleFolder, loadServerParts, seedServerParts, peopleChanged } = useServerParts(
    props.ctx,
    info
);

/** The person card, and where it is pinned. One at a time: a second click moves this one. */
const card = ref<{ containerId: string; anchor: { x: number; y: number; width: number; height: number } }>();

/** Whose messages are mine — the handle the mirror resolved from the session (`readSelf`). */
const self = computed(() => readSelf(server.value));
/** The same account by the id a rename does not change (`isMine`). */
const selfId = computed(() => readSelfId(server.value));

/** Who `@` offers in the box (`offeredMentions`): asked by the composer as it completes. */
function mentionable(): Mentionable[] {
    return offeredMentions(messages.value, people.value, info.value?.kind, self.value);
}

const { bodies, bodyTexts, bodiesFailed, loadBodies, bodyChanged, bodyOf, shownInfo, shownBody, resetTexts } =
    useMessageTexts(win, threadOf);

const { outgoing, becoming, outgoingHere, withOutgoing, wasPending, discardOutgoing } = useOutgoingRows(
    win,
    self,
    selfId,
    retryOutgoing
);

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

/** Everything in the window that belongs in the transcript — see `lib/window.ts` for what does not. */
const channel = computed(() => transcriptRows(messages.value).filter((row) => !becoming.value.has(row.info.messageId)));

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
    return asEntries(channel.value).slice(drawnStart.value);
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
 * The view's root: the box the right-click menu is positioned in, and the one that holds both the
 * transcript and the thread panel.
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

const rowsShown = useRowSettling(win, transcript, log, wasPending);
const { settling, waiting, waitShown } = rowsShown;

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
    // Broken by day, exactly as the transcript is. A thread used to carry one hardcoded "Replies"
    // rule instead, which told the reader something they could already see — the replies are the
    // messages below the one that started them — while withholding the thing a thread needs to say
    // more than the channel does: *when*. A thread is often answered days after it was opened, and
    // the first reply's day is the one that is genuinely surprising.
    return asEntries(rows);
});

/** The thread as drawn, with what was sent into it from here — see {@link drawn}. */
const drawnThread = computed(() =>
    withOutgoing(
        threadReplies.value,
        outgoing.value.filter((sent) => sent.threadId && sent.threadId === threadParent.value?.info.messageId)
    )
);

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
    observeView(element);
});

/**
 * One element around everything in the transcript's scroller, so that its height can be watched
 * (`conversation/reader-scroll.ts`).
 */
const reel = useTemplateRef<HTMLElement>("reel");
const scroll = useReaderScroll(log, reel, atNewest);
const { noteReader, stickToBottom } = scroll;

const {
    readPage,
    loadAround,
    drawFirstScreen,
    drawDownTo,
    fillTheView,
    onScroll,
    onWheel,
    onTouchStart,
    onTouchMove,
    onKeydown
} = useWindowPaging({
    win,
    channel,
    drawnStart,
    hasOlder,
    loadBodies,
    rows: rowsShown,
    scroll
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
const { draftId: formDraftId, open: formOpen } = useFormRequests(roomId);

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

const { landedOn, jumpTo, revealMessage } = useMessageJumps({
    win,
    view,
    threadOf,
    panel,
    loadBodies,
    loadAround,
    drawDownTo,
    scroll
});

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
    // Only so it is not unhandled while the room is read: awaited below, where a failure is reported.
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
            rowsShown.opening = firstScreen;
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

/** "Import the whole history", from the top of the transcript (ADR 0069) — see `conversation/room-import.ts`. */
const { importing, importRun, importLine, importWholeRoom, stopImport, arrivalsMayBeAnImport } = useRoomImport(
    win,
    load
);

/** What the mirror writes, taken one container at a time (`conversation/room-changes.ts`). */
const onRoomChange = useRoomChanges({
    win,
    room,
    server,
    reachedStart,
    bodies,
    loadBodies,
    bodyChanged,
    peopleFolder,
    peopleChanged,
    importRun,
    arrivalsMayBeAnImport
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
 * Reading a room is what marks it read and clears its unread badge, as in every chat client there is.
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
    resetTexts();
    // A room opens on its newest message, whatever the reader was doing in the one being left.
    scroll.resetReader();
    settling.value = new Set();
    topDrawn.value = undefined;
    rowsShown.opening = undefined;
    // A refusal belongs to the room it was refused for: the rail shows one room after another
    // through this same component, and a shared account among them is the normal case.
    markRefused = false;
    void opened();
});

/**
 * **A room whose first read failed reads itself again** when the connection comes back.
 *
 * The first read was the only one: a notification tapped as the phone woke, with the network still
 * coming back and the copy not holding the room yet, failed once and the room stayed empty however long
 * one waited, until it was closed and opened again (2026-11-27). Only a room that never loaded — one
 * that did follows its changes as they arrive.
 */
function readAgainIfNeverRead(): void {
    if (!room.value && failure.value && !loading.value) {
        loading.value = true;
        void opened();
    }
}
props.ctx.onDispose(props.ctx.events.on("shell.reconnected", readAgainIfNeverRead));
watch(
    () => props.ctx.core.reachability.value,
    (reach) => {
        if (reach === "online") {
            readAgainIfNeverRead();
        }
    }
);

onMounted(() => {
    void opened();
    const stop = props.ctx.containers.onChanged(onRoomChange);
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
const { sheet, openMessageMenu, closeSheet } = useMessageMenu({
    ctx: props.ctx,
    view,
    self,
    selfId,
    policy,
    siteUrl,
    canDiscuss,
    box: (where) => (where === "thread" ? threadComposer.value : composer.value),
    quote,
    openThread,
    startDiscussion,
    startForward,
    bodyOf
});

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
const composer = useTemplateRef<ComposerBox>("composer");
const threadComposer = useTemplateRef<ComposerBox>("threadComposer");
const sidePanel = useTemplateRef<HTMLElement>("sidePanel");
// The room and the thread panel inside it, each outlined while a drop would land in it — the same
// outline every surface that takes a drop draws (`@note/ui/lib/drop-highlight`). This used to draw
// nothing on purpose, "the cursor already carries" it; but the next pane over lit up for the same
// drag, and a room that stays blank reads as one that will refuse (2026-11-27).
const roomDrop = useDropHighlight(view);
const threadDrop = useDropHighlight(sidePanel);
function overDrop(event: DragEvent, where: "room" | "thread"): void {
    // The room's target is the whole view and the thread panel sits inside it, so the panel — which
    // is the inner element and therefore first — has already answered by the time this runs there.
    // Files from the desktop as well as containers from the sidebar: both used to be taken only by
    // the editor at the bottom, and only once somebody had clicked it into one. The effect is the
    // badge saying which of the two things shift is about to do.
    const files = isFileDrag(event);
    const accepts = (files || isContainerDrag(event)) && props.ctx.permission.value !== "view";
    (where === "thread" ? threadDrop : roomDrop).take(event, accepts, !files && event.shiftKey ? "link" : "copy");
}

async function onDrop(event: DragEvent, where: "room" | "thread"): Promise<void> {
    // The side panel listing threads has no reply box until one is opened; the room's message then.
    await dropInto(event, where === "thread" ? (threadComposer.value ?? composer.value) : composer.value);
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
        :data-note-dropping="roomDrop.dropping.value || undefined"
        @dragover="overDrop($event, 'room')"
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
                <Glyph name="back" />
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
                    <Glyph name="speech" />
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

                <CheckNowButton :busy="refreshing" @click="refresh" />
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
                            <!-- Less than a pixel, sized by `evenOut` (reader-scroll.ts) so the transcript
                             is always a whole number of pixels tall. -->
                            <div data-slot="chat-log-even" aria-hidden="true" />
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
                ref="sidePanel"
                data-testid="chat-side-panel"
                :data-note-dropping="threadDrop.dropping.value || undefined"
                @dragover="overDrop($event, 'thread')"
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
                        <Glyph name="back" />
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
                        <Glyph name="close" />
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
