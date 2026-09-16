<script setup lang="ts">
import Composer from "../components/Composer.vue";
import { ScrollArea } from "@note/ui/scroll-area";
import { registerNavigator } from "../lib/navigators";
import MessageRow from "../components/MessageRow.vue";
import DiscussionList from "../components/DiscussionList.vue";
import NewDiscussionDialog from "../components/NewDiscussionDialog.vue";
import PersonCard from "../components/PersonCard.vue";
import RoomMark from "../components/RoomMark.vue";
import ThreadList from "../components/ThreadList.vue";
import { discussionsOf, oneLine, threadsIn } from "../lib/threads";
import {
    continues,
    dayLabel,
    editable,
    readAvatars,
    readEditPolicy,
    readMessage,
    readSelf,
    readRoom,
    sameDay,
    type MessageInfo
} from "../lib/config";
import { readSiteUrl, readUploadPolicy } from "../lib/config";
import { recordBodies, unsettled, wantedBodies, type BodyEntry, type BodyRow } from "../lib/bodies";
import { restartAnimations, revealIn, settles } from "@note/ui/lib/reveal";
import { Button } from "@note/ui/button";
import { containerFromDrag, isContainerDrag, openMenu, type MenuItem } from "@note/editor-document";
import { everyChild, maybeContainer } from "@note/plugin-api";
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
}>();

interface Entry {
    container: Container;
    info: MessageInfo;
    run: boolean;
    /** The divider above this message, on the first message of each day. */
    day: string;
}

interface Stored {
    container: Container;
    info: MessageInfo;
}

/** How many messages are on screen to begin with, and how many more each step upwards adds. */
const PAGE = 40;
/** How close to the top counts as "at the top", in pixels. A page arrives before the reader lands. */
const NEAR_TOP = 240;

const room = shallowRef<Container>();
const server = shallowRef<Container>();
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
/** How many of the mirrored messages are drawn, counted from the newest. */
const shown = ref(PAGE);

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
const people = shallowRef(new Map<string, { containerId: string; status: string }>());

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
        // Drawn from this machine's copy where there is one, and read again when the server disagrees
        // (ADR 0173) — the faces and the panel beside a conversation, not the conversation.
        const partsAgain = { onUpdate: () => void loadServerParts(owner) };
        const sections = await props.ctx.containers.children(owner.id, { limit: 20, ...partsAgain });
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
        const pages = await Promise.all(
            wanted.map((section) => everyChild(props.ctx.containers, section.id, partsAgain))
        );
        siblings.value = pages.flat().filter((entry) => entry.type === "rocketchat-channel");

        if (!folder) {
            people.value = new Map();
            return;
        }
        const found = new Map<string, { containerId: string; status: string }>();
        for (const person of await everyChild(props.ctx.containers, folder.id, partsAgain)) {
            const config = (person.config as Record<string, unknown> | null) ?? {};
            const username = typeof config.username === "string" ? config.username : "";
            if (username) {
                found.set(username, {
                    containerId: person.id,
                    status: typeof config.status === "string" ? config.status : "offline"
                });
            }
        }
        people.value = found;
    } catch {
        // A face without a dot is the same face. Nothing here is worth failing a conversation for.
        people.value = new Map();
        siblings.value = [];
    }
}
/** Whose messages are mine — the handle the mirror resolved from the session (`readSelf`). */
const self = computed(() => readSelf(server.value));

/** Everything said in the room itself — a thread's replies live in the panel, not in the channel. */
const channel = computed(() => messages.value.filter((entry) => !entry.info.threadId));
/** Whether anything above what is drawn can still be reached, here or on the server. */
const hasOlder = computed(() => shown.value < channel.value.length || !reachedStart.value);

const transcript = computed<Entry[]>(() => {
    const rows = channel.value.slice(Math.max(0, channel.value.length - shown.value));
    return rows.map((entry, index) => ({
        container: entry.container,
        info: entry.info,
        run: continues(rows[index - 1]?.info, entry.info),
        day: index === 0 || !sameDay(rows[index - 1]!.info.at, entry.info.at) ? dayLabel(entry.info.at) : ""
    }));
});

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
 * captures it (ADR 0087), so the room arrives inside the client with the rail beside it, which is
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
    const rows = messages.value.filter((entry) => entry.info.threadId === parentId);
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

function bodyOf(container: Container): string {
    return bodies.value.get(container.id)?.text ?? "";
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

function lastCorrectable(): { containerId: string } | undefined {
    const now = Date.now();
    for (let index = channel.value.length - 1; index >= 0; index -= 1) {
        const entry = channel.value[index]!;
        if (!editable(entry.info, policy.value, self.value, now)) {
            // Only the newest of mine is offered — ↑↑ walking back through a conversation is a
            // different gesture, and one whose ↓ half has to exist too. The scan continues past
            // somebody else's messages and stops at the first of mine that is out of the window.
            if (entry.info.username === self.value) {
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
const correctable = (): { containerId: string } | undefined => lastCorrectable();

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
    return props.ctx.permission.value !== "view" && editable(entry.info, policy.value, self.value, now.value);
}

/** The address the chat server calls itself by — what a quote has to be written against. */
const siteUrl = computed(() => readSiteUrl(server.value));
/** What this server will take as an attachment, so a composer negotiates an export it can upload. */
const uploads = computed(() => readUploadPolicy(server.value));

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
    await box?.accept(container.id, "embed");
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
    const row = rowFor(containerId);
    const viewport = row ? scrollerFor(row) : undefined;
    if (!row || !viewport) {
        // `exact` (ADR 0087): the message is not among the rows this room has loaded, and handing it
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
 * Showing a message somebody found somewhere else (ADR 0059, ADR 0060).
 *
 * Three things stand between a search hit and the reader seeing it, and each is why this is not
 * simply `jumpTo`:
 *
 * - **the room may not be loaded yet.** A reveal arrives with the view, not after it, so the first
 *   step is to wait for the transcript rather than to conclude the message is not there;
 * - **it may be above the window.** Only the newest {@link shown} messages are drawn, so a message
 *   further up has no row to scroll to until the window is widened to include it;
 * - **it may be a thread reply**, which is deliberately not in the channel at all — it lives in the
 *   panel beside it, and the panel has to be opened on the right parent first.
 *
 * `false` when none of that finds it — a message the mirror has never fetched, most often. The shell
 * then opens it in a tab, which is what a link to something out of reach has always done here.
 */
async function revealMessage(containerId: string): Promise<boolean> {
    const entry = await settles(() => messages.value.find((row) => row.container.id === containerId));
    if (!entry) {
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
         * which is the exact failure the capture rule exists to prevent (ADR 0060).
         */
        const parent = messages.value.find((row) => row.info.messageId === entry.info.threadId);
        if (!parent) {
            // The reply is mirrored but the message it answers is not — history fetched from the
            // middle. There is no thread to open, and the shell's tab is the honest answer.
            return false;
        }
        threadOf.value = parent.container.id;
        panel.value = "threads";
        /**
         * The panel's rows, like the transcript's, draw nothing until their text is in hand — and
         * `visible` only counts a thread's replies once `threadOf` names it, which is why this is
         * after the assignment rather than beside it.
         */
        await loadBodies(visible(messages.value, shown.value));
    } else {
        const at = channel.value.findIndex((row) => row.container.id === containerId);
        if (at === -1) {
            return false;
        }
        // Counted from the newest, which is what `shown` means; widening is never narrowing.
        shown.value = Math.max(shown.value, channel.value.length - at);
        /**
         * **Before scrolling, not after.**
         *
         * Widening the window admits rows whose text is not in hand, and this transcript deliberately
         * draws nothing until it is. So the rows appear in a batch some time after `shown` changes,
         * each one adding height *above* the target — and a scroll issued before that lands on
         * whatever happened to be at that offset, which in practice was the bottom of the room.
         */
        await loadBodies(visible(messages.value, shown.value));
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

    await nextTick();
    const row = await settles(() => rowFor(containerId));
    const viewport = row ? scrollerFor(row) : undefined;
    if (!row || !viewport) {
        return false;
    }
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
 * Every mirrored message in the room, in the order it was said.
 *
 * Paged through to the end, because the newest are at the end: children come back oldest first, and
 * the last page is the one a conversation opens on. The cap is a backstop against a room somebody has
 * scrolled a very long way up — what bounds this in practice is the mirror, which only holds what has
 * been asked for.
 */
async function readMessages(): Promise<Stored[]> {
    const rows: Stored[] = [];
    let after: string | undefined;
    for (let page = 0; page < 12; page += 1) {
        /*
         * **This machine's own copy first, where there is one** (ADR 0173).
         *
         * A transcript is up to twelve of these one after another, and on a slow connection that is
         * twelve round trips before a single message is on screen — for messages this app is holding
         * on disk. So the copy answers, the room draws, and the platform is asked behind it; a page
         * the server says differently about comes back through `reloadSoon`, which re-reads the room.
         */
        const answer = await props.ctx.containers.children(roomId.value, {
            limit: 200,
            after,
            onUpdate: reloadSoon
        });
        for (const child of answer.items) {
            if (child.type === "rocketchat-message") {
                rows.push({ container: child, info: readMessage(child) });
            }
        }
        if (!answer.nextCursor) {
            break;
        }
        after = answer.nextCursor;
    }
    return rows.sort((left, right) => Date.parse(left.info.at) - Date.parse(right.info.at));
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
            texts = await props.ctx.containers.contents(
                wanted.map((row) => row.id),
                {
                    /*
                     * **Applied, not re-read** (ADR 0173). The copy's bodies go up at once and the
                     * server's replace them here — and it has to be here, because a body already
                     * recorded is one {@link wantedBodies} does not ask for again, so a reload would
                     * keep whatever the copy said. A service writing content announces nothing
                     * (there is no change event for it), which is exactly why the text this machine
                     * holds can be behind while the row that carries it is not.
                     */
                    onUpdate: (fresh) => {
                        if (roomId.value === asking) {
                            bodies.value = recordBodies(wanted, bodies.value, fresh, Date.now());
                        }
                    }
                }
            );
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
    scheduleBodyRetry(described);
}

function bodyRow(entry: Stored): BodyRow {
    return { id: entry.container.id, editedAt: entry.info.editedAt, createdAt: entry.container.createdAt };
}

/**
 * Asking again for texts that could not be trusted yet — a failed read, a create or an edit whose
 * write the platform does not announce (there is no change event for a service writing content).
 *
 * One timer, re-armed only while something is waiting. A failure backs off, and gives up after a
 * handful of tries; the next change in the room reloads anyway, which asks again.
 */
let bodyRetry: ReturnType<typeof setTimeout> | undefined;
let bodyFailures = 0;

function scheduleBodyRetry(rows: BodyRow[]): void {
    clearTimeout(bodyRetry);
    bodyRetry = undefined;
    if (bodiesFailed.value) {
        bodyFailures += 1;
        if (bodyFailures > 5) {
            return;
        }
    } else {
        bodyFailures = 0;
        if (!unsettled(rows, bodies.value, Date.now())) {
            return;
        }
    }
    const delay = bodiesFailed.value ? Math.min(30_000, 1000 * 2 ** bodyFailures) : 2000;
    bodyRetry = setTimeout(() => void loadBodies(visible(messages.value, shown.value)), delay);
}

onBeforeUnmount(() => clearTimeout(bodyRetry));

/** The messages that will be on screen: the visible tail, plus whatever an open thread holds. */
function visible(rows: Stored[], count: number): Stored[] {
    const channelRows = rows.filter((entry) => !entry.info.threadId);
    const tail = channelRows.slice(Math.max(0, channelRows.length - count));
    const parent = rows.find((entry) => entry.container.id === threadOf.value);
    if (!parent) {
        return tail;
    }
    return [...tail, parent, ...rows.filter((entry) => entry.info.threadId === parent.info.messageId)];
}

/**
 * Opening a room, and every reload after that.
 *
 * **Nothing here talks to RocketChat.** What is on screen comes from the platform's own copy — the
 * room row, its messages, their text — so opening a conversation costs what reading our database
 * costs, and a chat server that is slow, unreachable or asleep cannot make this pane slow. Fetching
 * is `opened()`'s job, after the transcript is up.
 *
 * The order still matters within that: the messages, their text and the faces are all in hand before
 * any of them is drawn, which is the whole of the "no flicker" story.
 */
async function load(options: { keepShown?: boolean } = {}): Promise<void> {
    failure.value = "";
    try {
        const container = await props.ctx.containers.get(roomId.value);
        reachedStart.value = readRoom(container).reachedStart;

        // The server is for the faces and the header, not for the messages: a lookup that failed is
        // drawn without them, and the next reload asks again, rather than failing the whole room.
        const [rows, owner] = await Promise.all([
            readMessages(),
            findServer(container).catch((error: unknown) => {
                props.ctx.log.debug("could not find the server above a room", { error: String(error) });
                return undefined;
            })
        ]);
        if (!options.keepShown) {
            shown.value = PAGE;
        }
        await loadBodies(visible(rows, shown.value));

        room.value = container;
        server.value = owner;
        messages.value = rows;
        void loadServerParts(owner);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

/**
 * Reading the room again, once, for a burst of reasons to.
 *
 * Coalesced, because a page of history arrives as forty separate creations in the space of a second
 * and each one of them is a change on this room. Forty reloads of the same conversation is work
 * nobody sees the result of, and while they were in flight the view spent the second re-reading
 * containers rather than drawing them. The copy-first reads above call this too (ADR 0173): a
 * transcript is several pages, and the server can disagree about each of them.
 */
let reloadPending: ReturnType<typeof setTimeout> | undefined;
function reloadSoon(): void {
    clearTimeout(reloadPending);
    reloadPending = setTimeout(() => void load({ keepShown: true }), 300);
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
 * Scrolling upwards: more of what is mirrored, and then more of what is not.
 *
 * The reader's place is kept by measuring from the *bottom* — content is being inserted above them,
 * so the distance to the end is the thing that has not changed. Scroll position measured from the top
 * would move by exactly the height of what just arrived, which is the classic version of this bug.
 */
async function showOlder(): Promise<boolean> {
    if (paging.value || loading.value || !hasOlder.value) {
        return false;
    }
    paging.value = true;
    const element = log.value;
    const fromBottom = element ? element.scrollHeight - element.scrollTop : 0;
    const before = shown.value;
    try {
        if (shown.value >= channel.value.length) {
            reachedStart.value = await pull();
            await load({ keepShown: true });
        }
        shown.value = Math.min(shown.value + PAGE, channel.value.length);
        await loadBodies(visible(messages.value, shown.value));
        await nextTick();
        if (element) {
            element.scrollTop = element.scrollHeight - fromBottom;
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
        // A page that could not be fetched is not a page that will arrive if asked again immediately.
        return false;
    } finally {
        paging.value = false;
    }
    return shown.value > before;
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
        if (!(await showOlder())) {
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
    if (atBottom()) {
        pinned.value = true;
    } else if (readerIsScrolling()) {
        pinned.value = false;
    }
    if (element.scrollTop < NEAR_TOP) {
        void showOlder();
    }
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
        await load({ keepShown: true });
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
        window.addEventListener(
            "pointerup",
            () => {
                readerHolding = false;
                readerAt = performance.now();
            },
            { once: true }
        );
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
    if (force || atBottom()) {
        pinned.value = true;
    }
    await nextTick();
    if (pinned.value) {
        toBottom();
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
        if (pinned.value) {
            toBottom();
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
            await load({ keepShown: true });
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
    // A refusal belongs to the room it was refused for: the rail shows one room after another
    // through this same component, and a shared account among them is the normal case.
    markRefused = false;
    void opened();
});

onMounted(() => {
    void opened();

    // Reloading when the mirror writes something — coalesced by `reloadSoon`, which says why.
    const stop = props.ctx.containers.onChanged((event) => {
        // The **server** container as well as the room: it is where the mirror writes the editing
        // policy, and an open conversation that never re-read it went on offering Edit for hours
        // after an administrator turned editing off. Measured: the menu still offered it four seconds
        // after `Message_AllowEditing` went false and the mirror had written the change.
        if (
            event.parentId !== roomId.value &&
            event.containerId !== roomId.value &&
            event.containerId !== server.value?.id
        ) {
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

function openMessageMenu(entry: Entry, at: { x: number; y: number }, where: "room" | "thread"): void {
    const root = view.value;
    if (!root) {
        return;
    }
    // The box beside the message that was clicked: in the thread panel that is the thread's own.
    const box = where === "thread" ? threadComposer.value : composer.value;
    const mine = self.value.length > 0 && entry.info.username === self.value;
    const items: MenuItem[] = [];
    if (mine) {
        items.push({
            label: "Edit",
            icon: "pencil",
            // The clock is read here, at the click, for the same reason `correctable` is a function:
            // the window closes while the room is open, and an item decided earlier lies about now.
            disabled:
                props.ctx.permission.value === "view" || !editable(entry.info, policy.value, self.value, Date.now()),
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
    items.push({ label: "Copy the text", icon: "copy", run: () => void copyText(entry.container) });
    openMenu(root, at.x, at.y, items);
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
    accept(containerId: string, mode: "embed" | "link"): Promise<void>;
    startCorrection(containerId: string): Promise<void>;
    focus(): Promise<void>;
}
const composer = useTemplateRef<ComposerBox>("composer");
const threadComposer = useTemplateRef<ComposerBox>("threadComposer");
function overDrop(event: DragEvent): void {
    // The room's target is the whole view and the thread panel sits inside it, so the panel — which
    // is the inner element and therefore first — has already answered by the time this runs there.
    if (event.defaultPrevented || !isContainerDrag(event)) {
        return;
    }
    // Both halves matter: `preventDefault` is what makes this a drop target at all, and the effect is
    // what draws the badge saying which of the two things shift is about to do. Nothing else is
    // drawn: the pointer carries the badge, and the pane not offering to split is the rest of the
    // answer — a dashed panel over half the window to say "you may let go here" is a lot of furniture
    // for a fact the cursor already carries.
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = event.shiftKey ? "link" : "copy";
    }
}

async function onDrop(event: DragEvent, where: "room" | "thread"): Promise<void> {
    if (event.defaultPrevented) {
        return;
    }
    const dropped = containerFromDrag(event);
    if (!dropped) {
        return;
    }
    event.preventDefault();
    const target = where === "thread" ? threadComposer.value : composer.value;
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
         scroller — a menu opened inside either of those would be clipped by it. -->
    <div
        ref="view"
        class="chat-conversation relative flex h-full min-h-0 min-w-0 flex-col text-[0.875rem] text-foreground"
        :style="composerCeiling"
        data-slot="chat-conversation"
        @dragover="overDrop"
        @drop="onDrop($event, 'room')"
    >
        <header
            v-if="showHeader"
            class="flex flex-none items-center gap-2 border-b border-border px-4 [block-size:var(--chat-head)]"
        >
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

        <div class="flex min-h-0 flex-1">
            <div class="relative flex min-h-0 min-w-0 flex-1 flex-col">
                <!-- The reader's own input is listened for on the whole scroll area, scrollbar
                     included, because it — and not the scroll event — is what gives up the pin. -->
                <ScrollArea
                    class="min-h-0 flex-1"
                    data-slot="chat-log"
                    @scroll.capture="onScroll"
                    @wheel.capture.passive="noteReader"
                    @touchmove.capture.passive="noteReader"
                    @keydown.capture="noteReader"
                    @pointerdown.capture="noteReader"
                >
                    <!-- One element around everything in the scroller, so that its height can be
                         watched: a `ResizeObserver` on the scroller itself would report the pane,
                         which does not change when an embed inside it finishes mounting. -->
                    <div ref="reel" class="px-4 pt-3 pb-4">
                        <p v-if="failure" class="mt-[0.4rem] px-4 text-destructive">{{ failure }}</p>
                        <p v-else-if="loading" class="mt-[0.4rem] px-4 text-muted-foreground select-none">Loading…</p>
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

                        <!-- The top of what is loaded. Reaching it *is* the request for more, so there is
                         nothing to press here: either a page is on its way, or this is the beginning
                         of the room and there is no page to ask for. -->
                        <p
                            v-else-if="paging"
                            class="mt-1 mb-3 flex justify-center text-[0.75rem] text-muted-foreground"
                        >
                            <span class="select-none">Loading earlier messages…</span>
                        </p>
                        <p
                            v-else-if="!hasOlder"
                            class="mt-1 mb-3 flex justify-center text-[0.75rem] text-muted-foreground opacity-70"
                        >
                            <span class="select-none">The beginning of the conversation</span>
                        </p>

                        <template v-for="entry in transcript" :key="entry.container.id">
                            <p
                                v-if="entry.day"
                                class="chat-day mt-4 mb-2 flex items-center gap-3 text-[0.75rem] text-muted-foreground"
                            >
                                <span>{{ entry.day }}</span>
                            </p>
                            <MessageRow
                                :ctx="ctx"
                                :container="entry.container"
                                :info="entry.info"
                                :body="bodyOf(entry.container)"
                                :run="entry.run && !entry.day"
                                :avatars="avatars"
                                :people="people"
                                :server-id="server?.id ?? ''"
                                :self="self"
                                :active="entry.container.id === threadOf"
                                :correcting="entry.container.id === correctingId"
                                :flash="entry.container.id === landedOn"
                                :can-edit="canEdit(entry)"
                                @person="card = $event"
                                @open-thread="openThread"
                                @shown="stickToBottom()"
                                @menu="openMessageMenu(entry, $event, 'room')"
                                @quote="quote($event, 'room')"
                                @jump="jumpTo"
                                @edit="composer?.startCorrection($event.id)"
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

                <Composer
                    ref="composer"
                    :ctx="ctx"
                    :room-id="roomId"
                    :correctable="correctable"
                    :site-url="siteUrl"
                    :uploads="uploads"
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
                v-if="panelShowing"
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
                class="relative flex min-h-0 flex-none flex-col"
                :style="{ flexBasis: `${threadPx}px` }"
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
                                :info="threadParent.info"
                                :body="bodyOf(threadParent.container)"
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
                            <template v-for="reply in threadReplies" :key="reply.container.id">
                                <p
                                    v-if="reply.day"
                                    class="chat-day mt-4 mb-2 flex items-center gap-3 text-[0.75rem] text-muted-foreground"
                                >
                                    <span>{{ reply.day }}</span>
                                </p>
                                <MessageRow
                                    :ctx="ctx"
                                    :container="reply.container"
                                    :info="reply.info"
                                    :body="bodyOf(reply.container)"
                                    :run="reply.run && !reply.day"
                                    :avatars="avatars"
                                    :people="people"
                                    :server-id="server?.id ?? ''"
                                    :self="self"
                                    :correcting="reply.container.id === correctingId"
                                    :flash="reply.container.id === landedOn"
                                    :can-edit="canEdit(reply)"
                                    @person="card = $event"
                                    @menu="openMessageMenu(reply, $event, 'thread')"
                                    @quote="quote($event, 'thread')"
                                    @jump="jumpTo"
                                    @edit="threadComposer?.startCorrection($event.id)"
                                />
                            </template>
                        </div>
                    </ScrollArea>
                    <Composer
                        ref="threadComposer"
                        :ctx="ctx"
                        :room-id="roomId"
                        :thread-id="threadParent.info.messageId"
                        :site-url="siteUrl"
                        :uploads="uploads"
                        placeholder="Reply in this thread…"
                        @correcting="correctingId = $event"
                    />
                </template>
            </aside>
        </div>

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
