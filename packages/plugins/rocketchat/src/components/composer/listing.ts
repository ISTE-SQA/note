/**
 * Which drafts the room holds, for the composer — found when the room opens and followed afterwards.
 *
 * A module of its own because it is the box's view of the room rather than of its document: listing
 * the drafts, handing sent ones to the conversation, and answering the room's change events without
 * re-listing the room for every message that lands in it.
 */

import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import type { Ref, ShallowRef } from "vue";
import { listDrafts, readSending } from "../../lib/draft";
import { isOutgoing, putOutgoing } from "../../lib/outgoing";

/** What the listing reads of the composer's props, at the moment it looks. */
interface ListingProps {
    ctx: ContainerContext;
    roomId: string;
    threadId?: string;
    draftId?: string;
}

/** What the listing keeps up to date in the box, and the steps it takes on it. */
interface ListingBox {
    draft: ShallowRef<Container | undefined>;
    drafts: ShallowRef<Container[]>;
    draftNow: ShallowRef<Container | undefined>;
    starting: Ref<boolean>;
    /** Opens a draft's document into the box. */
    attach(container: Container): Promise<void>;
    /** Lets go of the draft without touching it. */
    detach(): void;
    /** Whether the box is in somebody's hands: a correction, a send, a form or written text. */
    busy(): boolean;
}

type RoomChange = Parameters<Parameters<ContainerContext["containers"]["onChanged"]>[0]>[0];

interface ListingState {
    props: Readonly<ListingProps>;
    box: ListingBox;
    pendingLoad: ReturnType<typeof setTimeout> | undefined;
    appeared: Set<string>;
    pendingLook: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Sent drafts found in a listing — this window's own, still on their way, or another window's, or one
 * a closed window left mid-send — handed to the conversation to draw. The body is read once here; the
 * row does not follow later edits to it, because nothing edits a message that has been sent.
 */
async function adoptOutgoing(state: ListingState, sent: Container[]): Promise<void> {
    const props = state.props;
    const unknown = sent.filter((candidate) => !isOutgoing(props.roomId, candidate.id));
    if (unknown.length === 0) {
        return;
    }
    const texts = await props.ctx.containers
        .contents(unknown.map((candidate) => candidate.id))
        .catch(() => new Map<string, string>());
    for (const candidate of unknown) {
        const sending = readSending(candidate);
        // One that says what it became is not on its way: it is that message (`finished`).
        if (sending && !sending.adoptedAs) {
            putOutgoing(props.roomId, {
                draft: candidate,
                body: texts.get(candidate.id) ?? "",
                threadId: props.threadId ?? "",
                sending
            });
        }
    }
}

/**
 * What is already here — the agent's drafts, the ones from before this tab was closed, another
 * window's.
 *
 * **A refresh as well as an opening.** It is called on mount, on a room change, and every time
 * something under the room appears or goes, so it has to leave a box that is being typed into exactly
 * as it found it: the listing updates the arrows, and only a box holding *nothing* is given a draft
 * to hold. The one exception is an attached draft that is no longer in the listing — sent or thrown
 * away from another window — which is let go here rather than left bound to a row the server has
 * taken away.
 */
async function load(state: ListingState): Promise<void> {
    const { props, box } = state;
    if (box.starting.value) {
        return;
    }
    try {
        const listed = await listDrafts(props.ctx, props.roomId, props.threadId ?? "");
        // A draft that has been sent is a message on its way, not something this box can hold: the
        // conversation draws it (ADR 0025). **Including one this window is still preparing**: its
        // `sending` lives only in `outgoing.ts` until the service accepts the request, so the server's
        // row still reads as a plain draft — and a room closed and opened again mid-send put the text
        // being sent back into the box (2026-11-27).
        const found = listed.filter((candidate) => !readSending(candidate) && !isOutgoing(props.roomId, candidate.id));
        await adoptOutgoing(
            state,
            listed.filter((candidate) => readSending(candidate))
        );
        box.drafts.value = found;
        const attached = box.draft.value;
        if (attached && !found.some((candidate) => candidate.id === attached.id)) {
            box.detach();
        }
        // `begin`, or a switch, may have made or taken one while the listing was in flight; the box
        // has a draft either way, and attaching a second would leave the editor bound to a document
        // nobody is writing into.
        if (box.starting.value) {
            return;
        }
        if (box.draft.value) {
            await giveWayToNewer(state, found);
            return;
        }
        const asked = found.find((candidate) => candidate.id === props.draftId);
        const wanted = asked ?? found[0];
        if (wanted) {
            await box.attach(wanted);
            if (!asked) {
                await giveWayToNewer(state, found);
            }
        }
    } catch (error) {
        props.ctx.log.debug("could not look for a draft", { error: String(error) });
    }
}

/**
 * **An empty box gives way to a draft that arrived after it** — the agent's, or one from another
 * window. Otherwise the agent's poll sat behind a blank draft while the box showed nothing, and the
 * blank one was only ever there because somebody once clicked the box. Only a box with nothing in it,
 * and only for a newer draft: a box somebody has written in is theirs, and an empty one they just made
 * with **+** is the newest there is. The focus is not moved: the agent finishing is not a reason to
 * take it.
 */
async function giveWayToNewer(state: ListingState, found: Container[]): Promise<void> {
    const box = state.box;
    const current = box.draft.value;
    if (!current || box.busy()) {
        return;
    }
    const newer = found.filter((candidate) => candidate.id !== current.id && candidate.createdAt > current.createdAt);
    const target = newer[newer.length - 1];
    if (!target) {
        return;
    }
    // Shown, not swapped: the blank draft is left as it is. This runs in every window that has the
    // room open, prompted by somebody else's draft rather than by anything done here, and a window
    // whose copy of the text is a beat behind would delete a draft another window is typing into.
    // The blank one goes the ordinary way, when somebody leaves it (`releaseDraft`).
    box.detach();
    await box.attach(target);
}

/**
 * A draft that appeared, or went, somewhere else.
 *
 * **The draft is a container, and the box only looked for it once.** `load` runs when the room is
 * opened and when it changes, so a window that had the room open before anybody started typing kept
 * the inert placeholder: the container existed, its CRDT was syncing, and this composer had never
 * been told to go and find it. Opening the room again picked it up — which is exactly the report,
 * "it appears after a reopen, and then live editing works fine". Live editing was never the broken
 * half; *finding* the document was.
 *
 * The same listener answers the other direction. Sending from the other window deletes the draft and
 * makes a fresh one, so a box still bound to the old container would be writing into a row the
 * server has taken away.
 *
 * Coalesced, because a room gains children for reasons that have nothing to do with drafts — a page
 * of mirrored history is forty creations in a second — and the answer to all of them is the same one
 * listing.
 */
function draftsMayHaveChanged(state: ListingState): void {
    clearTimeout(state.pendingLoad);
    state.pendingLoad = setTimeout(() => {
        if (!state.box.starting.value) {
            void load(state);
        }
    }, 200);
}

/**
 * Something new in the room — and **almost never a draft**, so it is looked at before the room is.
 *
 * `load` lists every child of the room, because a draft can sit anywhere in it. Answering each
 * creation with that listing was the desktop app freezing during "Import the whole history": the
 * import writes thousands of messages into the room a few a second, every one of them re-listed the
 * whole room five hundred rows at a time, the listings overlapped once the room was large enough for
 * one to outlast the 200 ms debounce, and in the desktop app every page went through the main
 * process's copy — 598 listings of 500 rows for 100 messages into a 6,000-message room, 13 s of main
 * process CPU in 23 s. Now the new rows are read by id, together, and the room is listed only when
 * one of them is a draft.
 */
function siblingAppeared(state: ListingState, containerId: string): void {
    state.appeared.add(containerId);
    clearTimeout(state.pendingLook);
    state.pendingLook = setTimeout(() => void lookAtAppeared(state), 200);
}

async function lookAtAppeared(state: ListingState): Promise<void> {
    const ids = [...state.appeared];
    state.appeared.clear();
    if (ids.length === 0) {
        return;
    }
    try {
        const rows = await state.props.ctx.containers.many(ids);
        if ([...rows.values()].some((row) => row.type === "rocketchat-draft")) {
            draftsMayHaveChanged(state);
        }
    } catch (error) {
        // Could not tell: list the room, which is what every creation used to cost.
        state.props.ctx.log.debug("could not read what appeared in the room", { error: String(error) });
        draftsMayHaveChanged(state);
    }
}

/** A container changed somewhere: the attached draft, a sibling of it under the room, or neither. */
function roomChanged(state: ListingState, event: RoomChange): void {
    const { props, box } = state;
    // Drawn from containers, not from their text: a document settling is nothing to redraw (ADR 0135).
    if (event.change === "content") {
        return;
    }
    if (event.containerId === box.draft.value?.id) {
        // Gone, or filed somewhere else: either way this box is no longer the way into it.
        if (event.change === "deleted" || event.change === "moved") {
            box.detach();
            draftsMayHaveChanged(state);
            return;
        }
        // Its settings: a form the service opened on it, answers the agent drafted (ADR 0231).
        const id = event.containerId;
        void props.ctx.containers
            .get(id)
            .then((fresh) => {
                if (box.draft.value?.id === id) {
                    box.draftNow.value = fresh;
                }
            })
            .catch((error: unknown) => {
                props.ctx.log.debug("could not read the attached draft again", { error: String(error) });
            });
        return;
    }
    // A sibling appearing or going: the one that is attached is unaffected, but the row of arrows
    // above it counts them, so `2/3` would go on saying 3 after somebody in another window sent
    // one of the three.
    if (event.parentId !== props.roomId) {
        return;
    }
    if (event.change === "deleted") {
        // Only a draft this box knows about can change what it counts; a message going is not one.
        if (box.drafts.value.some((candidate) => candidate.id === event.containerId)) {
            draftsMayHaveChanged(state);
        }
    } else if (event.change === "created" || event.change === "restored") {
        siblingAppeared(state, event.containerId);
    }
}

/**
 * The room's drafts as the box sees them. `load` lists them and attaches one when the box holds none
 * (see above); `roomChanged` is the listener for the room's change events, and `stopListing` clears
 * the listings still waiting on their debounce.
 */
export function draftListing(
    props: Readonly<ListingProps>,
    box: ListingBox
): { load(): Promise<void>; roomChanged(event: RoomChange): void; stopListing(): void } {
    const state: ListingState = {
        props,
        box,
        pendingLoad: undefined,
        appeared: new Set<string>(),
        pendingLook: undefined
    };
    return {
        load: () => load(state),
        roomChanged: (event) => roomChanged(state, event),
        stopListing: () => {
            clearTimeout(state.pendingLoad);
            clearTimeout(state.pendingLook);
        }
    };
}
