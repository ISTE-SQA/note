/**
 * What the mirror writes, taken one container at a time: a message spliced into the window, a sent
 * draft handing its row over to the message it became, a text read again, the people's dots, and the
 * room's own row re-read once for a burst.
 *
 * A module of its own because it is the view's one listener on the platform's changes, and the rules
 * for which change means what are the same whatever else the view is doing.
 */
import { maybeContainer } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { onBeforeUnmount, type Ref, type ShallowRef } from "vue";
import { readMessage, readRoom } from "../../lib/config";
import { readSending } from "../../lib/draft";
import { dropOutgoing, isOutgoing, outgoingGone, refreshOutgoing } from "../../lib/outgoing";
import type { BodyEntry } from "../../lib/bodies";
import { absorb, type Stored } from "../../lib/window";
import type { RoomWindow } from "./model";

/** A change the platform announces (`ContainerApi.onChanged`). */
type Change = { containerId: string; parentId: string | null; change: string };

/** The parts of the view a change can touch. */
interface ChangeParts {
    win: RoomWindow;
    room: ShallowRef<Container | undefined>;
    server: ShallowRef<Container | undefined>;
    reachedStart: Ref<boolean>;
    bodies: ShallowRef<Map<string, BodyEntry>>;
    loadBodies(rows: Stored[]): Promise<void>;
    bodyChanged(containerId: string): void;
    peopleFolder: Readonly<Ref<string>>;
    peopleChanged(): void;
    /** An import is running (`room-import.ts`): its writes are not drawn one at a time. */
    importRun: Readonly<Ref<unknown>>;
    arrivalsMayBeAnImport(): void;
}

/** {@link ChangeParts}, and what the listener keeps between changes. */
interface ChangeState extends ChangeParts {
    /** The {@link absorbChange} reads that have not finished, in the order the changes arrived. */
    changesInFlight: Set<Promise<void>>;
    /**
     * The room's own row, and anything the window has been told about, read again once for a burst.
     *
     * Coalesced, because a page of history arrives as fifty separate creations in the space of a second
     * and each one of them is a change on this room. What is coalesced is now much smaller than it was:
     * the *messages* are spliced in one at a time by {@link absorbChange}, and this is left with the
     * room's row — the unread count, the topic, the editing policy.
     */
    reloadPending: ReturnType<typeof setTimeout> | undefined;
}

/**
 * The listener for the view's changes, over the parts in `parts`. Call during setup: the coalescing
 * timer is cleared when the view unmounts. The view subscribes the listener once it is mounted.
 */
export function useRoomChanges(parts: ChangeParts): (event: Change) => void {
    const state: ChangeState = { ...parts, changesInFlight: new Set<Promise<void>>(), reloadPending: undefined };
    onBeforeUnmount(() => clearTimeout(state.reloadPending));
    return (event) => onChange(state, event);
}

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
function onChange(state: ChangeState, event: Change): void {
    const { win, server, peopleFolder, importRun, changesInFlight } = state;
    const { roomId, messages } = win;
    if (peopleFolder.value && event.parentId === peopleFolder.value) {
        state.peopleChanged();
        return;
    }
    if (event.change === "content") {
        state.bodyChanged(event.containerId);
        return;
    }
    /*
     * A catch-up names a container destroyed while the socket was down by its id alone (`parentId`
     * null: there is no row left to say where it was). Recognised by the id instead — a message on
     * screen, or an outgoing row whose draft the service finished with — or the sent draft stayed a
     * "sending" row for good.
     */
    const ours =
        event.parentId === roomId.value ||
        (event.change === "deleted" &&
            event.parentId === null &&
            (isOutgoing(roomId.value, event.containerId) ||
                messages.value.some((row) => row.container.id === event.containerId)));
    if (ours) {
        // An import is rewriting the room, a message at a time; it is read again once it is done.
        if (importRun.value) {
            return;
        }
        if (event.change === "created") {
            state.arrivalsMayBeAnImport();
        }
        if (event.change === "deleted") {
            // Before anything else, so a draft listing still in flight cannot adopt it afterwards.
            outgoingGone(event.containerId);
            if (isOutgoing(roomId.value, event.containerId)) {
                handOver(state, event.containerId);
                return;
            }
            messages.value = messages.value.filter((row) => row.container.id !== event.containerId);
            return;
        }
        const absorbing = absorbChange(state, event.containerId).finally(() => changesInFlight.delete(absorbing));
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
    reloadSoon(state);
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
async function absorbChange(state: ChangeState, containerId: string): Promise<void> {
    const { win, bodies } = state;
    const { ctx, roomId, messages, atNewest } = win;
    if (isOutgoing(roomId.value, containerId)) {
        // A sent draft whose state moved: the service naming what it became, another window failing it.
        const draft = await maybeContainer(ctx.containers, containerId);
        if (draft && readSending(draft)?.adoptedAs) {
            // Handed over: the same as its deletion, which is the service's next write.
            outgoingGone(containerId);
            handOver(state, containerId);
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
    const container = await maybeContainer(ctx.containers, containerId);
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
    await state.loadBodies([arrival]);
    messages.value = absorb(messages.value, arrival);
}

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
function handOver(state: ChangeState, draftId: string): void {
    const room = state.win.roomId.value;
    void Promise.allSettled([...state.changesInFlight]).then(() => dropOutgoing(room, draftId));
}

function reloadSoon(state: ChangeState): void {
    const { win, room, reachedStart } = state;
    clearTimeout(state.reloadPending);
    state.reloadPending = setTimeout(() => {
        void (async () => {
            const container = await maybeContainer(win.ctx.containers, win.roomId.value);
            if (container) {
                room.value = container;
                reachedStart.value = readRoom(container).reachedStart;
            }
        })();
    }, 300);
}
