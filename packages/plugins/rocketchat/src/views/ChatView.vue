<script setup lang="ts">
import { Button } from "@note/ui/button";
import { ScrollArea } from "@note/ui/scroll-area";
import { Input } from "@note/ui/input";
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuTrigger
} from "@note/ui/context-menu";
import Conversation from "./Conversation.vue";
import NewChannelDialog from "../components/NewChannelDialog.vue";
import RoomFace from "../components/RoomFace.vue";
import { listLabel, readAvatars, readSelf } from "../lib/config";
import { registerNavigator } from "../lib/navigators";
import { drawnIndexOf, FLAT, sectionsOf, unreadIn, windowOf, type GroupedRooms, type RoomRow } from "../lib/rooms";
import { startChatDrag } from "../lib/drag";
import { markRoomRead, mayRun, roomActions, runRoomAction } from "../lib/room-menu";
import { readPeople } from "../lib/people";
import { containerFromDrag, isContainerDrag, isFileDrag } from "@note/editor-document";
import { centreIn, settles } from "@note/ui/lib/reveal";
import { noClickThrough } from "@note/ui/lib/click-through";
import { everyChild, traceOpen } from "@note/plugin-api";
import type { ContainerContext, SearchScope } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { previewText } from "../lib/preview";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";

/**
 * A RocketChat server, or one section of one: the rooms on the left, the conversation on the right
 * (§7.7).
 *
 * The same component draws both, because they are the same thing at two scopes — the server's view is
 * the whole rail, a section's view is that section's rows and nothing else. That is what makes the
 * folders in the tree worth opening: a section is a place you can be, with the layout you already
 * know, rather than a label on a group of rows.
 *
 * The **conversation is drawn here**, inside this view, rather than by asking the shell for a second
 * pane — the same line the mail list draws (§7.6). A plugin arranging its own surface is entitled to;
 * a plugin deciding where its successor goes in the shell's layout is not.
 *
 * **A pane too narrow for two columns shows one**: the room over the rail, the way a phone does chat,
 * with a back arrow in the room's strip — and `Alt+←` or the mouse's back button (`ui.backStep`) —
 * leading to the rooms. It used to open the room in a tab of its own, which on a phone-sized window meant a tab per
 * room and no way back to the list but to find its tab. The rail is only covered, not unmounted, so
 * it keeps its scroll, and widening the pane puts the two columns back with the same room open.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const groups = shallowRef<GroupedRooms[]>([]);
const loading = ref(true);
const failure = ref("");
const refreshing = ref(false);

/** Everything this view is *doing* lives in the view, so splitting a pane does not reset it. */
const selected = props.ctx.view.ref<string | undefined>("selected", undefined);

/*
 * The room on screen, told to the shell: it can see this tab and not which room is open inside it, and
 * a notification about a message in that room is one the person is already reading.
 */
watch(selected, (roomId) => props.ctx.ui.showing?.(roomId ? [roomId] : []), { immediate: true });
const filter = props.ctx.view.ref("filter", "");
const railWidth = props.ctx.view.ref("railWidth", 260);
const collapsed = props.ctx.view.ref<string[]>("collapsed", []);

const paneEl = ref<HTMLElement>();
const paneWidth = ref(0);

/**
 * Below this the pane holds one column, and a room is drawn over the rail instead of beside it.
 *
 * Halved from the 820 it was, which was a threshold set from a maximised window: a pane that is half
 * a laptop screen never reached it, so the split this view is *for* was something only a wide monitor
 * ever saw. The floor is now exactly what the two columns need — a rail narrow enough to still read as
 * a list of names, and a transcript that keeps a message on a line — so anything wider than the sum
 * splits, and the arithmetic below can always honour it.
 */
const SPLIT_AT = 420;
const MIN_RAIL = 160;
const MIN_ROOM = 260;
const STEP = 24;

/**
 * How long a `reveal` waits for the pane to be measured before deciding it can show nothing.
 *
 * A frame or two is all it ever takes. This is the backstop for a pane that never gets a width at all
 * — a window minimised while the mirror was still fetching — where the shell's own fallback is the
 * right answer and waiting for one that is not coming is not.
 */
const MEASURED_WITHIN = 2000;

/**
 * Showing a message the reader found somewhere else (ADR 0028).
 *
 * This is what `openCapture` on `rocketchat-server` buys: a hit on a mirrored message opens the
 * **client**, with the room selected and the message scrolled to and lit, rather than one message on
 * its own with no room around it and no history above it.
 *
 * The room has to be selected before there is a transcript to scroll, and selecting it mounts a
 * different `Conversation` — hence the `nextTick` and the `key` on that component. Its own registrar
 * stands down while it is mounted underneath us, so there is exactly one answer per context.
 *
 * **And it is asked before it has been laid out** (ADR 0028). Capture opens this client and hands it
 * the message the moment the instance registers, which is a frame or two before the pane has a width
 * — so `canSplit` was `false`, there was no conversation column to ask, and this answered "I cannot
 * show that" about a room it was about to be perfectly able to show. The shell believed it and opened
 * the message in a tab of its own, which is exactly the bare message with no room around it that the
 * capture rule exists to prevent: reported as an embedded message opening itself instead of the chat,
 * and true of a search hit and a `/c/<id>` link in the same way, whenever the client was not already
 * open. Waiting for the measurement is the whole fix — a pane that really is too narrow still answers
 * `false`, one frame later.
 */
props.ctx.onDispose(
    registerNavigator(props.ctx, {
        async reveal(roomId, messageId): Promise<boolean> {
            traceOpen("rc: reveal");
            await settles(() => (paneWidth.value > 0 ? paneWidth.value : undefined), MEASURED_WITHIN);
            traceOpen("rc: pane measured", paneWidth.value);
            if (roomId && selected.value !== roomId) {
                selected.value = roomId;
                await nextTick();
                traceOpen("rc: room selected");
            }
            if (roomId) {
                // Drawn is not shown: a room past the first screen of the rail was selected and marked,
                // and the rail stayed at its top with the mark thousands of pixels below it.
                const viewport = railEl.value?.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]");
                const row = viewport?.querySelector<HTMLElement>("[data-selected]");
                if (viewport && row) {
                    centreIn(viewport, row, "nearest");
                }
            }
            if (!messageId) {
                // A hit on the **room itself**: selecting it is the whole of showing it. True only if
                // the room is actually on screen — in a pane too narrow to split there is no
                // conversation column, and claiming success would swallow the click.
                return roomId !== undefined && showing.value === roomId;
            }
            return (await conversation.value?.revealMessage(messageId)) ?? false;
        },
        /**
         * The room on screen, then the whole server (ADR 0059).
         *
         * A chat server is one container holding every room, so the panel sees the same subtree
         * whether `#backlog` is open beside it or nothing at all. This is the only place that knows
         * which — and it knows the room's **name** too, which is what the section is headed with.
         *
         * No `#` in the label: a direct message is a `rocketchat-channel` like any other and its title
         * is a person's name, so a glyph typed in front of it would read "#Anna Meier" (`lib/hits.ts`
         * says the same about a row's breadcrumb).
         */
        scopes(): SearchScope[] {
            const server: SearchScope = {
                containerId: props.ctx.containerId,
                label: props.ctx.container.value.title,
                upstream: true
            };
            const room = selected.value
                ? groups.value.flatMap((group) => group.rooms).find((entry) => entry.id === selected.value)
                : undefined;
            // Only when it is actually on screen: in a pane too narrow to split, the rail is all there
            // is and no room is being read.
            return room && showing.value === room.id
                ? [{ containerId: room.id, label: room.title, upstream: true }, server]
                : [server];
        }
    })
);

/**
 * The room a right-click landed on, for the one menu the rail has.
 *
 * One `ContextMenu` around the whole list rather than one per row: the rail draws hundreds of rooms,
 * and reka's trigger already anchors the menu at the pointer, so all a row has to say is which room
 * it is. A right-click that is not on a room — a section heading, the space under the last room — is
 * `preventDefault`ed here, which is what reka's trigger checks (after a tick) before opening, so it
 * opens nothing rather than an empty menu.
 */
const menuRoom = shallowRef<RoomRow>();

function pickMenuRoom(event: MouseEvent): void {
    // Inside this shadow root the target is not retargeted: the listener is on the rail's own element.
    const id = (event.target as Element | null)?.closest?.("[data-room-id]")?.getAttribute("data-room-id");
    menuRoom.value = id
        ? sections.value.flatMap((section) => section.rooms).find((entry) => entry.container.id === id)
        : undefined;
    if (!menuRoom.value) {
        event.preventDefault();
    }
}

/** A reader with `view` on somebody else's account may not mark its rooms read upstream. */
const canMarkRead = computed(() => props.ctx.permission.value !== "view");

/** The "new channel" dialog. One at a time, and the rail is the only place it opens from. */
const makingChannel = ref(false);

const isSection = computed(() => props.ctx.container.value.type === "rocketchat-group");
const only = computed(() =>
    isSection.value
        ? ((props.ctx.container.value.config as Record<string, unknown> | null)?.group as string)
        : undefined
);
const canSplit = computed(() => paneWidth.value >= SPLIT_AT);

/**
 * Whether the rail is the whole pane rather than a column beside a transcript — the same threshold
 * that decides whether the two can be shown at once (`SPLIT_AT`), which is the only sense in which
 * this plugin knows what a phone is.
 *
 * The **pane** and not the window, deliberately. The shell's own phone shell is a window-width
 * decision (ADR 0210) and is not something a plugin is told about, and it would be the wrong signal
 * anyway: a chat in a narrow split on a wide monitor has exactly this problem, and a chat filling a
 * 900px window on a tablet does not.
 *
 * Declared **above `sections`**, which reads it: a `computed` body is lazy, but this one is read
 * during setup, so a later `const` is a live temporal dead zone rather than a style point. It threw
 * "Cannot access 'phone' before initialization" and the whole view drew as a plugin that would not
 * render — with `vue-tsc` and the linter both clean.
 */
const phone = computed(() => !canSplit.value);

const sections = computed(() =>
    sectionsOf(groups.value, { filter: filter.value, only: only.value, flat: phone.value })
);

/**
 * How many rooms are in the DOM, grown by {@link WINDOW_STEP} as the reader nears the end of the rail.
 *
 * Every room is still listed — the filter searches all of them — but a server with thousands put
 * thousands of rows on screen at once. The mail list draws a folder the same way (`MailList.vue`).
 */
const WINDOW_STEP = 100;
/** How close to the end of what is drawn, in pixels, before the next step is drawn. */
const GROW_WITHIN = 800;
const rendered = ref(WINDOW_STEP);
const drawnSections = computed(() => windowOf(sections.value, rendered.value, isCollapsed));

// A different filter is a different list, and it starts at its top.
watch(filter, () => {
    rendered.value = WINDOW_STEP;
    // And the reader is put at that top. Left scrolled down, the shorter rail clamps the offset near its
    // new end, the scroll event that fires grows the window straight back, and the rooms on screen are
    // the last few of the filtered list rather than its first.
    const viewport = railEl.value?.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]");
    if (viewport) {
        viewport.scrollTop = 0;
    }
});

/**
 * The selected room is always drawn, wherever it sorts: a reveal, a discussion picked from the
 * conversation, or a selection remembered from before can all name a room past the first window, and
 * an unmarked rail beside its conversation reads as the rail not knowing which room this is.
 */
watch([selected, sections], () => {
    const at = selected.value ? drawnIndexOf(sections.value, selected.value, isCollapsed) : -1;
    if (at !== -1) {
        rendered.value = Math.max(rendered.value, at + 1 + WINDOW_STEP);
    }
});

const railEl = ref<HTMLElement>();

function onRailScroll(): void {
    const viewport = railEl.value?.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]");
    // Counted over the open sections only: a folded one draws no rows, so growing for it draws nothing.
    const drawable = sections.value
        .filter((section) => !isCollapsed(section.group))
        .reduce((total, section) => total + section.rooms.length, 0);
    if (
        viewport &&
        rendered.value < drawable &&
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < GROW_WITHIN
    ) {
        rendered.value += WINDOW_STEP;
    }
}

/**
 * The **server** this rail belongs to, which is not always the container it is drawn for.
 *
 * A section's view is this same component one level down (`rocketchat-group`), and a channel is made
 * on the account rather than on one of its three folders — so "make a channel" asks the parent there.
 * Empty for a section whose parent is somehow missing, which turns the button off rather than
 * calling an action on a container that is not a server.
 */
const serverId = computed(() => (isSection.value ? (props.ctx.container.value.parentId ?? "") : props.ctx.containerId));

/** A reader with `view` on somebody else's account may not make rooms in it. */
const canCreate = computed(() => props.ctx.permission.value !== "view" && serverId.value.length > 0);

/**
 * The width the rail is actually drawn at, which is not always the width the reader left it at.
 *
 * `railWidth` is remembered across panes (`ctx.view`), and a rail dragged to 400 on a wide monitor
 * would otherwise be drawn at 400 in a 420px pane and leave the transcript twenty pixels. The clamp
 * that guards the *drag* has to guard the *render* too, or the split degrades into a rail with a
 * sliver beside it precisely on the small screens this threshold was lowered for. Remembered width is
 * unchanged: widen the pane again and the rail comes back to where it was left.
 */
const railPx = computed(() => clampWidth(railWidth.value));

/**
 * The room's second line: what was last said, and — in a room with more than two people in it — who.
 *
 * The speaker is named only where it distinguishes anything. A direct message has one other person in
 * it and their name is already the row's title, so prefixing it would print the same name twice on
 * two lines. In a channel it is most of the information: "Ben: on my way" and "on my way" are
 * different rows to somebody deciding which to open.
 */
function previewOf(row: RoomRow): string {
    // Read again here as well as by the service, because a line stored before the service did it is
    // the markup itself — and it stays the room's line until somebody next says something there.
    const said = row.info.lastText ? previewText(row.info.lastText) : "";
    if (!said) {
        return row.info.lastAt ? "" : "Nothing said yet";
    }
    const named = row.info.kind !== "d" && row.info.lastBy;
    return named ? `${row.info.lastBy}: ${said}` : said;
}
const showing = computed(() => selected.value);
/** One column, and the room is the one on screen: the rail is underneath it. */
const stacked = computed(() => !canSplit.value && showing.value !== undefined);
/** What the rail is called, for where back leads from a room drawn over it. */
const railLabel = computed(() => (isSection.value ? props.ctx.container.value.title : "the rooms"));

let withdrawBack: (() => void) | undefined;
watch(
    [stacked, railLabel],
    ([one, label]) => {
        withdrawBack?.();
        withdrawBack = one ? props.ctx.ui.backStep?.(label, closeRoom) : undefined;
    },
    { immediate: true }
);
onBeforeUnmount(() => withdrawBack?.());

function closeRoom(): void {
    selected.value = undefined;
}
const anyRooms = computed(() => groups.value.some((group) => group.rooms.length > 0));

/**
 * The server container, for the faces: the mirror keeps `username → blob` on it. It is this view's own
 * container when this is the server, and is fetched when this is one of its sections.
 */
const parentServer = shallowRef<Container>();
const serverContainer = computed(() => (isSection.value ? parentServer.value : props.ctx.container.value));
const avatars = computed(() => readAvatars(serverContainer.value));
const self = computed(() => readSelf(serverContainer.value));

/** `username → the person`, from the server's people folder: the name and the status beside a face. */
const people = shallowRef(new Map<string, { status: string; name: string }>());
/** Which folder that was, so a status changing in it redraws the dots. */
const peopleFolder = ref("");

async function loadPeople(): Promise<void> {
    const id = serverId.value;
    if (!id) {
        return;
    }
    try {
        if (isSection.value) {
            parentServer.value = await props.ctx.containers.get(id);
        }
        const children = await props.ctx.containers.children(id, { limit: 20 });
        const folder = children.items.find((entry) => entry.type === "rocketchat-people");
        peopleFolder.value = folder?.id ?? "";
        if (!folder) {
            people.value = new Map();
            return;
        }
        // All of them: a person past the first page had no name and no status beside their face. The
        // conversation beside the rail reads the same folder as it opens, and `readPeople` makes
        // the two one walk.
        people.value = await readPeople(props.ctx.containers, folder.id);
    } catch {
        // A room without a face is still a room with a name. Nothing here is worth an error line.
    }
}

/**
 * What {@link RoomFace} draws for one row.
 *
 * The other people in a direct message are its members less this account. A room mirrored before the
 * members were has none yet — until the next full pass — and for a one-to-one conversation the
 * person is then found by name instead, since RocketChat names the room after them.
 */
function faceOf(row: RoomRow): InstanceType<typeof RoomFace>["$props"] {
    const base = { kind: row.info.kind, discussion: Boolean(row.info.parentRoomId) };
    if (row.info.kind !== "d") {
        return base;
    }
    // RocketChat's own name for a conversation of two is the other person, and it is the one answer
    // here that does not lean on knowing this account's handle — which, renamed and stale, drew every
    // direct message as a pair of faces with this account in it (2026-10-09).
    let others = row.info.peer ? [row.info.peer] : row.info.members.filter((member) => member !== self.value);
    if (others.length === 0 && row.info.members.length > 0) {
        // A conversation with yourself: the face is your own.
        others = row.info.members;
    }
    if (others.length === 0) {
        const byName = [...people.value].find(([, person]) => person.name === row.container.title)?.[0];
        others = byName ? [byName] : [];
    }
    if (others.length > 1) {
        const anyoneHere = others.some((member) => people.value.get(member)?.status === "online");
        return { ...base, others, count: row.info.memberCount, ...(anyoneHere ? { status: "online" } : {}) };
    }
    const handle = others[0] ?? "";
    const blobId = avatars.value[handle];
    const person = people.value.get(handle);
    return {
        ...base,
        others: handle ? [handle] : [],
        name: person?.name ?? row.container.title,
        avatarUrl: blobId && serverContainer.value ? props.ctx.blobs.contentUrl(blobId, serverContainer.value.id) : "",
        ...(person ? { status: person.status } : {})
    };
}

/**
 * The rail again, once, for a burst of reasons to draw it.
 *
 * A mirror pass rewrites a room's unread count and last-synced time as two writes, and a read marks
 * one more, and the point of the rail is that it is one list.
 */
let railSoon: ReturnType<typeof setTimeout> | undefined;
/** When the first change of the current burst arrived, so a long burst still redraws every two seconds. */
let railBurstSince: number | undefined;
function railChanged(): void {
    clearTimeout(railSoon);
    railBurstSince ??= Date.now();
    const waited = Date.now() - railBurstSince;
    railSoon = setTimeout(
        () => {
            railBurstSince = undefined;
            void load();
        },
        waited >= 2000 ? 0 : 250
    );
}

/**
 * The rail's listing, one at a time, and once more after a change that came in while it was out.
 *
 * Two listings racing each other used to leave whichever finished last on screen, and that was not
 * always the later one — so a burst of messages across rooms could leave the rail in an order from
 * before the last of them, with no further change coming to redraw it.
 */
let railRead: Promise<void> | undefined;
let railAgain = false;
function load(): Promise<void> {
    if (railRead) {
        railAgain = true;
        return railRead;
    }
    railRead = (async () => {
        do {
            railAgain = false;
            await readRail();
        } while (railAgain);
    })().finally(() => {
        railRead = undefined;
    });
    return railRead;
}

async function readRail(): Promise<void> {
    failure.value = "";
    try {
        const own = props.ctx.container.value;
        // Every page, not the first: a room past it was simply not in the rail, with nothing to say so.
        if (isSection.value) {
            const rooms = await everyChild(props.ctx.containers, own.id);
            groups.value = [{ container: own, rooms: rooms.filter((item) => item.type === "rocketchat-channel") }];
        } else {
            const children = await everyChild(props.ctx.containers, own.id);
            const sections = children.filter((item) => item.type === "rocketchat-group");
            groups.value = await Promise.all(
                sections.map(async (container) => ({
                    container,
                    rooms: (await everyChild(props.ctx.containers, container.id)).filter(
                        (item) => item.type === "rocketchat-channel"
                    )
                }))
            );
        }
        // A room that has gone — left, or closed upstream — must not stay selected with an empty
        // conversation beside it.
        if (selected.value && !groups.value.some((group) => group.rooms.some((room) => room.id === selected.value))) {
            selected.value = undefined;
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

async function refresh(): Promise<void> {
    refreshing.value = true;
    try {
        await props.ctx.rpc({ containerId: props.ctx.containerId, action: "refresh" });
        await load();
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        refreshing.value = false;
    }
}

function openRoom(room: Container): void {
    selected.value = room.id;
    // Picking a room is picking who to write to, so the caret goes to its box — after the render,
    // because the conversation is keyed by the room and the one on screen is about to be replaced. Not
    // in one column: that is a phone, where a caret in the box is a keyboard over half the room before
    // anybody has read what was said in it.
    if (canSplit.value) {
        void nextTick(() => conversation.value?.focusComposer());
    }
}

/**
 * A room the **conversation** asked for — a discussion picked out of its side panel.
 *
 * It goes through `openRoom` rather than straight into `selected`, so a pane too narrow to hold two
 * columns still does the right thing: the room opens in a tab of its own, exactly as clicking it in
 * the rail would. The container is looked up in the rail's own listing first, because a discussion
 * mirrored a second ago may not be in it yet, and selecting an id no row has leaves an empty column.
 */
function selectRoom(containerId: string): void {
    const found = groups.value.flatMap((group) => group.rooms).find((room) => room.id === containerId);
    if (found) {
        openRoom(found);
        return;
    }
    // Not in this rail: a discussion under a room in a section this view does not show, or one the
    // listing has not caught up with. The shell's door, and the server captures it back (ADR 0028).
    props.ctx.ui.open(containerId);
}

/**
 * A channel that has just been made: into the rail, and then into it.
 *
 * The listing is re-read first because the mirror pass ran on the service's side of the call — the
 * room exists, and this view has not looked since.
 */
async function channelCreated(made: { containerId?: string }): Promise<void> {
    await load();
    if (made.containerId) {
        selectRoom(made.containerId);
    }
}

function toggleSection(group: string): void {
    collapsed.value = collapsed.value.includes(group)
        ? collapsed.value.filter((entry) => entry !== group)
        : [...collapsed.value, group];
}

/** A flat list has one section and it is never folded — there is no heading to fold it with. */
function isCollapsed(group: string): boolean {
    return group !== FLAT && collapsed.value.includes(group);
}

/** The section's own container, so its heading can open it as a place of its own. */
function sectionContainer(group: string): Container | undefined {
    return groups.value.find((entry) => {
        const config = (entry.container.config as Record<string, unknown> | null) ?? {};
        return config.group === group;
    })?.container;
}

/**
 * The separator between the rail and the conversation, as a handle — the same control the mail list
 * has, for the same reason: a column that is right on a laptop is a third of a wide monitor. Pointer
 * events with capture, because capture is what keeps the drag alive once the pointer leaves the strip.
 */
const dragging = ref(false);

function clampWidth(px: number): number {
    const room = paneWidth.value || px + MIN_ROOM;
    return Math.max(MIN_RAIL, Math.min(px, room - MIN_ROOM));
}

function startResize(event: PointerEvent): void {
    const handle = event.currentTarget as HTMLElement;
    const startX = event.clientX;
    // The width on screen, not the one in the view: they differ whenever a rail remembered from a
    // wider pane has been clamped, and starting from the remembered one makes the first pixel of the
    // drag a jump.
    const startWidth = railPx.value;
    handle.setPointerCapture(event.pointerId);
    dragging.value = true;

    const move = (moved: PointerEvent): void => {
        railWidth.value = clampWidth(startWidth + (moved.clientX - startX));
    };
    const stop = (): void => {
        dragging.value = false;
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
function nudge(by: number): void {
    railWidth.value = clampWidth(railPx.value + by);
}

/** A burst of status changes — a pass refreshing everybody — is one re-read of the people. */
let peopleSoon: ReturnType<typeof setTimeout> | undefined;
function peopleChanged(): void {
    clearTimeout(peopleSoon);
    peopleSoon = setTimeout(() => void loadPeople(), 250);
}

onMounted(() => {
    void load();
    void loadPeople();
    const stop = props.ctx.containers.onChanged((event) => {
        // Drawn from containers, not from their text: a document settling is nothing to redraw (ADR 0135).
        if (event.change === "content") {
            return;
        }
        // A new room, a renamed one, a changed unread count: all of them arrive as a change under
        // this server or one of its sections.
        const known =
            event.parentId === props.ctx.containerId ||
            groups.value.some((group) => group.container.id === event.parentId);
        if (known) {
            // Debounced like every other re-read here: the mirror's pass rewrites a room's unread
            // count and last-synced time as two writes, and a read marks one more, and each of them
            // used to be one whole re-listing of every room in every section.
            railChanged();
        }
        // A status moving, a person arriving, or — for a section, whose server is fetched rather than
        // handed in — a new face on the server.
        if (
            (peopleFolder.value && event.parentId === peopleFolder.value) ||
            (!peopleFolder.value && event.parentId === serverId.value) ||
            (isSection.value && event.containerId === serverId.value)
        ) {
            peopleChanged();
        }
    });
    props.ctx.onDispose(() => {
        clearTimeout(peopleSoon);
        clearTimeout(railSoon);
    });
    props.ctx.onDispose(stop);

    // The pane's own width, not the window's: this view is as often half a screen as all of it.
    const observer = new ResizeObserver((entries) => {
        paneWidth.value = entries[0]?.contentRect.width ?? 0;
    });
    if (paneEl.value) {
        paneWidth.value = paneEl.value.getBoundingClientRect().width;
        observer.observe(paneEl.value);
    }
    props.ctx.onDispose(() => observer.disconnect());
});
/**
 * A container dropped on the **rest of the pane** — the room list, the space under it, the splitter.
 *
 * The conversation takes its own drops and this stands back for it (`defaultPrevented`); what is left
 * is the half of the view that is a list of rooms, and a drag that ends there still means the message
 * being written in the room that is open. The frame is drawn over the conversation rather than under
 * the pointer, because that is where the container is about to go.
 *
 * With no room open there is no message to add to, so this refuses and the shell's pane takes the
 * drop back: it opens what was dragged, which is the only thing left that a drop here could mean.
 */
interface ConversationBox {
    accept(containerId: string, mode: "embed" | "link"): Promise<void>;
    acceptFiles(files: File[]): Promise<void>;
    /** Scrolls to a message and lights it, widening the drawn window or opening a thread to get there. */
    revealMessage(containerId: string): Promise<boolean>;
    focusComposer(): Promise<void>;
}
const conversation = useTemplateRef<ConversationBox>("conversation");

function overDrop(event: DragEvent): void {
    const files = isFileDrag(event);
    if (event.defaultPrevented || !showing.value || (!files && !isContainerDrag(event))) {
        return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = !files && event.shiftKey ? "link" : "copy";
    }
}

async function onDrop(event: DragEvent): Promise<void> {
    if (event.defaultPrevented) {
        return;
    }
    if (showing.value && isFileDrag(event)) {
        const files = [...(event.dataTransfer?.files ?? [])];
        event.preventDefault();
        await conversation.value?.acceptFiles(files);
        return;
    }
    const dropped = containerFromDrag(event);
    if (!dropped) {
        return;
    }
    event.preventDefault();
    await conversation.value?.accept(dropped.containerId, dropped.mode);
}
</script>

<template>
    <div
        ref="paneEl"
        class="chat-pane relative flex h-full min-h-0 text-[0.875rem] text-foreground"
        :data-split="canSplit ? '' : undefined"
        :data-stacked="stacked ? '' : undefined"
        data-slot="chat-view"
        @dragover="overDrop"
        @drop="onDrop"
    >
        <!-- A column of its own width wherever there is room for a conversation beside it, and the
             whole pane where there is not. -->
        <!-- A column: the search bar above, and the rooms scrolling under it. The bar used to be
             `sticky` inside the scroller, which kept it in place and put the scrollbar beside it too —
             the bar ran through the header rather than along the rooms. -->
        <div
            ref="railEl"
            class="flex min-h-0 min-w-0 flex-1 flex-col"
            :style="canSplit ? { flex: `0 0 ${railPx}px` } : undefined"
            :inert="stacked || undefined"
        >
            <header
                class="flex flex-none items-center gap-2 border-b border-border bg-background px-3 [block-size:var(--chat-head)]"
            >
                <Input
                    v-model="filter"
                    class="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-[0.6rem] text-[0.8125rem]"
                    type="search"
                    placeholder="Search rooms"
                    aria-label="Search rooms"
                />
                <!-- The controls as one group. The header's `gap-2` is the space between the
                         search field and *the buttons*; between two icon buttons it read as two
                         unrelated controls that happened to be near each other. -->
                <div class="flex flex-none items-center">
                    <!-- The only room somebody starts from nothing, so the only creation the rail
                         offers: a direct message is opened from a person and a discussion from the
                         room it hangs off. -->
                    <Button
                        v-if="canCreate"
                        class="size-8 text-muted-foreground"
                        variant="ghost"
                        size="icon"
                        type="button"
                        aria-label="New channel"
                        data-tip="New channel"
                        data-testid="chat-new-channel-button"
                        @click="makingChannel = true"
                    >
                        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                            <path
                                d="M12 5v14M5 12h14"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="2"
                                stroke-linecap="round"
                            />
                        </svg>
                    </Button>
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

            <!-- `scroll-area-fill` so the empty space under the last room is still part of the rail: the
                 pane takes a container dropped anywhere on it, and "anywhere" has to include the part
                 of a short list that is not rooms. -->
            <ScrollArea class="scroll-area-fill min-h-0 flex-1" @scroll.capture="onRailScroll">
                <ContextMenu>
                    <ContextMenuTrigger as-child>
                        <nav class="flex flex-1 flex-col pb-3" aria-label="Rooms" @contextmenu="pickMenuRoom">
                            <p v-if="failure" class="mt-[0.4rem] px-4 text-destructive">{{ failure }}</p>
                            <p v-else-if="loading" class="mt-[0.4rem] px-4 text-muted-foreground select-none">
                                Loading…
                            </p>
                            <p v-else-if="!anyRooms" class="mt-[0.4rem] px-4 text-muted-foreground select-none">
                                Nothing mirrored yet. “Check now” asks the server for the rooms this account is in.
                            </p>
                            <p
                                v-else-if="sections.length === 0"
                                class="mt-[0.4rem] px-4 text-muted-foreground select-none"
                            >
                                No room matches “{{ filter }}”.
                            </p>

                            <!--
                A section's heading is a heading *among* others: it separates this group of rooms from
                the next one and folds it away when you want the next one nearer. Opened on its own —
                which is what a `rocketchat-group` container is — there is no next one. The heading
                then labels the only thing on screen, with the tab above already carrying that name,
                and its one control folds the view into an empty rail with a title on it.

                So the rail is the rooms, and nothing else.
            -->
                            <!--
                `px-1.5` is the sidebar's gutter (`ContainerTree.vue`), and it is here for the same
                reason: a selected row is a filled, rounded box, and a rounded box that touches both
                walls of its column reads as a band across the rail with two corners cut off it. The
                rooms are the same kind of list as the tree beside them and are indented the same
                amount, so the two columns line up when they are on screen together.
            -->
                            <section
                                v-for="section in drawnSections"
                                :key="section.group"
                                class="px-1.5"
                                :class="isSection || section.group === FLAT ? 'mt-1' : 'mt-2'"
                            >
                                <div
                                    v-if="!isSection && section.group !== FLAT"
                                    class="group/section flex items-center gap-1 px-0.5"
                                >
                                    <button
                                        class="flex flex-1 cursor-pointer items-center gap-[0.35rem] rounded-md border-0 bg-none px-[0.4rem] py-1 text-left text-[0.75rem] font-semibold tracking-[0.04em] text-muted-foreground uppercase hover:text-foreground"
                                        type="button"
                                        :aria-expanded="!isCollapsed(section.group)"
                                        @click="toggleSection(section.group)"
                                    >
                                        <span
                                            class="inline-block text-[0.7rem] transition-transform duration-[120ms] ease-in-out data-[open]:rotate-90"
                                            :data-open="!isCollapsed(section.group) || undefined"
                                            aria-hidden="true"
                                            >▸</span
                                        >
                                        {{ section.title }}
                                        <span
                                            v-if="isCollapsed(section.group) && unreadIn(section) > 0"
                                            class="px-[0.15rem] text-[0.6875rem]/[1.25rem] font-semibold text-muted-foreground tabular-nums group-data-[unread]/room:text-foreground"
                                            >{{ unreadIn(section) }}</span
                                        >
                                    </button>
                                    <!-- A section is a container: it can be opened, and then it is this view again
                         with only these rooms in it. -->
                                    <Button
                                        v-if="!isSection && sectionContainer(section.group)"
                                        class="size-8 text-muted-foreground opacity-0 group-hover/section:opacity-100 focus-visible:opacity-100"
                                        variant="ghost"
                                        size="icon"
                                        type="button"
                                        :aria-label="`Open ${section.title} in a tab`"
                                        :data-tip="`Open ${section.title} in a tab`"
                                        @click="
                                            ctx.ui.open(sectionContainer(section.group)!.id, {
                                                exact: true,
                                                permanent: true
                                            })
                                        "
                                    >
                                        <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                                            <path
                                                d="M14 3h7v7M21 3l-9 9M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"
                                                fill="none"
                                                stroke="currentColor"
                                                stroke-width="2"
                                                stroke-linecap="round"
                                                stroke-linejoin="round"
                                            />
                                        </svg>
                                    </Button>
                                </div>

                                <!--
                                    Two shapes of the same row (`phone`). On a rail beside a
                                    transcript a room is one line — it is a *sidebar*, and the reader
                                    is looking at the conversation, not choosing one. On a phone the
                                    list is the whole screen and the thing being done is choosing, so
                                    it is the shape every chat application on a phone uses: a face big
                                    enough to recognise, the name and the time on one line, and what
                                    was last said under it with the unread count at the end.
                                -->
                                <ul v-if="isSection || !isCollapsed(section.group)" class="mt-[0.1rem] list-none p-0">
                                    <li v-for="row in section.rooms" :key="row.container.id">
                                        <button
                                            class="group/room flex w-full cursor-pointer border-0 text-left hover:bg-accent hover:text-accent-foreground data-[selected]:bg-secondary data-[selected]:text-secondary-foreground"
                                            :class="
                                                phone
                                                    ? 'items-start gap-3 rounded-lg px-2 py-2 data-[selected]:font-normal'
                                                    : 'items-center gap-[0.45rem] rounded-md px-2 py-[0.3rem] data-[selected]:font-medium'
                                            "
                                            type="button"
                                            draggable="true"
                                            :data-room-id="row.container.id"
                                            :data-selected="row.container.id === showing || undefined"
                                            :data-unread="row.info.unread > 0 || undefined"
                                            :aria-current="row.container.id === showing ? 'true' : undefined"
                                            @click="openRoom(row.container)"
                                            @dragstart="startChatDrag($event, row.container.id, row.container.title)"
                                        >
                                            <RoomFace v-bind="faceOf(row)" :large="phone" />

                                            <template v-if="phone">
                                                <span class="flex min-w-0 flex-1 flex-col gap-[0.1rem] py-[0.1rem]">
                                                    <span class="flex min-w-0 items-baseline gap-2">
                                                        <span
                                                            class="min-w-0 flex-1 truncate text-[0.9375rem] group-data-[unread]/room:font-semibold"
                                                            >{{ row.container.title }}</span
                                                        >
                                                        <!--
                                                            The time is the row's anchor on the right
                                                            and never wraps or shrinks: a list sorted
                                                            by it is read down that column.
                                                        -->
                                                        <span
                                                            v-if="row.info.lastAt"
                                                            class="flex-none text-[0.6875rem] text-muted-foreground group-data-[unread]/room:text-foreground"
                                                            >{{ listLabel(row.info.lastAt) }}</span
                                                        >
                                                    </span>
                                                    <span class="flex min-w-0 items-center gap-2">
                                                        <!--
                                                            One line, and a placeholder for none: a
                                                            server with `Store_Last_Message` off gives
                                                            every room an empty preview, and a row
                                                            that then collapses to one line beside
                                                            rows that have two reads as broken rather
                                                            than as quiet.
                                                        -->
                                                        <span
                                                            class="min-w-0 flex-1 truncate text-[0.8125rem] text-muted-foreground group-data-[unread]/room:text-foreground"
                                                            >{{ previewOf(row) }}</span
                                                        >
                                                        <!--
                                                            A filled pill rather than a bare number:
                                                            at the end of a line of grey text a number
                                                            on its own is read as part of the message.

                                                            `brand` and not `primary`, which is what
                                                            the shell's own unread badge uses — it is
                                                            the colour this product means by "there is
                                                            something here for you", and `primary` in
                                                            the light theme is very nearly black.
                                                        -->
                                                        <span
                                                            v-if="row.info.unread > 0"
                                                            class="inline-flex h-[1.125rem] min-w-[1.125rem] flex-none items-center justify-center rounded-full bg-brand px-[0.3rem] text-[0.6875rem] font-semibold text-brand-foreground tabular-nums"
                                                            :aria-label="`${row.info.unread} unread`"
                                                            >{{ row.info.unread > 99 ? "99+" : row.info.unread }}</span
                                                        >
                                                    </span>
                                                </span>
                                            </template>

                                            <template v-else>
                                                <span
                                                    class="min-w-0 flex-1 truncate group-data-[unread]/room:font-bold"
                                                    >{{ row.container.title }}</span
                                                >
                                                <span
                                                    v-if="row.info.unread > 0"
                                                    class="px-[0.15rem] text-[0.6875rem]/[1.25rem] font-semibold text-muted-foreground tabular-nums group-data-[unread]/room:text-foreground"
                                                    >{{ row.info.unread }}</span
                                                >
                                            </template>
                                        </button>
                                    </li>
                                </ul>
                            </section>
                        </nav>
                    </ContextMenuTrigger>
                    <!-- The room's menu (see `menuRoom`). What the sidebar's menu on the same room offers
                     that is about the room — its declared actions — plus what only a rail can mean:
                     open it here, or on its own. -->
                    <!-- A panel at the bottom edge on a phone (`@note/ui/base.css`): held open on a room in
                         the list, and as long as the plugin's declared actions make it. -->
                    <ContextMenuContent
                        v-if="menuRoom"
                        class="note-phone-sheet w-60"
                        data-testid="chat-room-menu"
                        @pointer-down-outside="noClickThrough"
                    >
                        <ScrollArea
                            class="scroll-area-bounded"
                            style="--scroll-area-bound: var(--note-sheet-body, calc(70vh - 3rem))"
                        >
                            <ContextMenuItem @select="openRoom(menuRoom.container)">
                                <component :is="ctx.ui.icon('message-square')" class="size-4 text-muted-foreground" />
                                Open
                            </ContextMenuItem>
                            <ContextMenuItem
                                @select="ctx.ui.open(menuRoom.container.id, { exact: true, permanent: true })"
                            >
                                <component :is="ctx.ui.icon('external-link')" class="size-4 text-muted-foreground" />
                                Open in a tab
                            </ContextMenuItem>
                            <ContextMenuSeparator />
                            <ContextMenuItem
                                :disabled="!canMarkRead || menuRoom.info.unread === 0"
                                @select="markRoomRead(ctx, menuRoom.container)"
                            >
                                <component :is="ctx.ui.icon('check-check')" class="size-4 text-muted-foreground" />
                                Mark as read
                            </ContextMenuItem>
                            <ContextMenuItem
                                v-for="action in roomActions"
                                :key="action.id"
                                :disabled="!mayRun(ctx, menuRoom.container, action)"
                                :data-tip="action.description"
                                data-tip-side="right"
                                @select="runRoomAction(ctx, menuRoom.container, action)"
                            >
                                <component :is="ctx.ui.icon(action.icon)" class="size-4 text-muted-foreground" />
                                {{ action.name }}
                            </ContextMenuItem>
                        </ScrollArea>
                    </ContextMenuContent>
                </ContextMenu>
            </ScrollArea>
        </div>

        <div
            v-if="canSplit"
            class="note-resizer"
            :data-dragging="dragging || undefined"
            role="separator"
            aria-orientation="vertical"
            :aria-valuenow="Math.round(railPx)"
            aria-label="Resize the room list"
            tabindex="0"
            @pointerdown="startResize"
            @keydown.left.prevent="nudge(-STEP)"
            @keydown.right.prevent="nudge(STEP)"
        ></div>

        <!-- A box of its own for the one-column case, because the conversation's root is `relative`
             and which of two position utilities wins is the stylesheet's order, not the markup's. -->
        <div
            v-if="showing"
            class="flex min-w-0"
            :class="stacked ? 'absolute inset-0 z-10 bg-background' : 'flex-1'"
            data-slot="chat-room-column"
        >
            <Conversation
                ref="conversation"
                :key="showing"
                :ctx="ctx"
                :room-id="showing"
                class="min-w-0 flex-1"
                :back-label="stacked ? railLabel : undefined"
                @open-room="selectRoom"
                @back="closeRoom"
            />
        </div>
        <p v-else-if="canSplit && anyRooms" class="flex-1 self-center text-center text-muted-foreground select-none">
            Pick a room on the left.
        </p>

        <NewChannelDialog
            v-if="canCreate"
            v-model:open="makingChannel"
            :ctx="ctx"
            :server-id="serverId"
            @created="channelCreated"
        />
    </div>
</template>
