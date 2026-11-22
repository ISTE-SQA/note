/**
 * Messages sent from this conversation that are not messages yet (ADR 0025), as transcript rows: which
 * drafts are drawn, under which key, signed by whom and saying what — and how each hands its place over
 * to the message it becomes.
 *
 * A module of its own because it is the one part of the transcript that is not the mirror's: it is
 * this window's copy of the drafts (`lib/outgoing.ts`), merged into the mirror's rows.
 */
import type { Container } from "@note/protocol";
import { computed, watch, type ComputedRef } from "vue";
import { continues, dayLabel, isMine, sameDay, type MessageInfo } from "../../lib/config";
import { discard, dropOutgoing, finished, outgoingGone, outgoingIn, type Outgoing } from "../../lib/outgoing";
import type { Entry, RoomWindow } from "./model";

/** A row as the template draws it: a message, or a sent draft (`sent`), under a key that survives the one becoming the other. */
interface Drawn extends Entry {
    key: string;
    sent?: Outgoing;
}

/** The drafts in sight, and what this view has recorded about the rows they were drawn as. */
interface OutgoingState {
    win: RoomWindow;
    self: ComputedRef<string>;
    outgoing: ComputedRef<Outgoing[]>;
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
    sentAs: Map<string, string>;
    /** Drafts that have been drawn as pending rows in this view. */
    drawnDrafts: Set<string>;
    selfName: ComputedRef<string>;
}

/** What {@link useOutgoingRows} hands the view. */
interface OutgoingRows {
    /** Every draft on its way in this room, never one that has already become its message. */
    outgoing: ComputedRef<Outgoing[]>;
    /** The upstream ids those drafts have already become, whose mirrored copies are left out. */
    becoming: ComputedRef<Set<string>>;
    /** The drafts sent into the room itself rather than into a thread. */
    outgoingHere: ComputedRef<Outgoing[]>;
    withOutgoing(messageRows: { container: Container; info: MessageInfo }[], sent: Outgoing[]): Drawn[];
    wasPending(containerId: string): boolean;
    discardOutgoing(entry: Outgoing): void;
}

/**
 * The sent drafts of the room in `win`, signed as `self`/`selfId`. `retry` is how a send that failed for
 * want of a network is tried again when it comes back. Call during setup: this sets up the watchers.
 *
 * Messages sent from here that are not messages yet (ADR 0025), drawn under the transcript as what was
 * written — and the upstream ids they have already become, whose mirrored copies are left out until the
 * service has turned the draft into one of them. Otherwise the translation RocketChat was sent (a table
 * as a picture) would flash up beside the row that says what was written.
 */
export function useOutgoingRows(
    win: RoomWindow,
    self: ComputedRef<string>,
    selfId: ComputedRef<string>,
    retry: (entry: Outgoing) => void
): OutgoingRows {
    const { roomId, messages } = win;
    /** Upstream ids of the messages in the window that carry what was written in Note — handed over. */
    const adopted = computed(
        () =>
            new Set(
                messages.value
                    .filter(
                        (row) => typeof (row.container.config as Record<string, unknown> | null)?.written === "string"
                    )
                    .map((row) => row.info.messageId)
            )
    );
    /** Never a draft that has already become its message, whatever brought it back (`finished`). */
    const outgoing = computed(() => outgoingIn(roomId.value).filter((entry) => !finished(entry, adopted.value)));
    letGoOfFinished(win, adopted);
    const becoming = computed(() => new Set(outgoing.value.flatMap((entry) => entry.sending.messageIds ?? [])));
    const outgoingHere = computed(() => outgoing.value.filter((entry) => !entry.threadId));

    const state: OutgoingState = {
        win,
        self,
        outgoing,
        sentAs: new Map<string, string>(),
        drawnDrafts: new Set<string>(),
        selfName: lastOwnName(win, self, selfId)
    };
    recordDrawnDrafts(state);
    retryWhenOnline(state, retry);
    return {
        outgoing,
        becoming,
        outgoingHere,
        withOutgoing: (messageRows, sent) => withOutgoing(state, messageRows, sent),
        wasPending: (containerId) => wasPending(state, containerId),
        discardOutgoing: (entry) => void discard(win.ctx, roomId.value, entry)
    };
}

// And let go of, so a draft that has been handed over is not held, or adopted again, by this window.
function letGoOfFinished(win: RoomWindow, adopted: ComputedRef<Set<string>>): void {
    const { roomId } = win;
    watch(
        () => outgoingIn(roomId.value).filter((entry) => finished(entry, adopted.value)),
        (done) => {
            for (const entry of done) {
                outgoingGone(entry.draft.id);
                dropOutgoing(roomId.value, entry.draft.id);
            }
        }
    );
}

/** Records each draft drawn, and the message it was sent as once the service names it (`sentAs`). */
function recordDrawnDrafts(state: OutgoingState): void {
    const { outgoing, drawnDrafts, sentAs } = state;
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
}

/** Messages and the sent drafts after them as **one** list, so a draft's row and its message share a key and a place. */
function withOutgoing(
    state: OutgoingState,
    messageRows: { container: Container; info: MessageInfo }[],
    sent: Outgoing[]
): Drawn[] {
    const { sentAs } = state;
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
            info: outgoingInfo(state, entry),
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
function lastOwnName(win: RoomWindow, self: ComputedRef<string>, selfId: ComputedRef<string>): ComputedRef<string> {
    const { messages } = win;
    return computed(() => {
        for (let index = messages.value.length - 1; index >= 0; index -= 1) {
            const info = messages.value[index]!.info;
            if (isMine(info, self.value, selfId.value) && info.authorName) {
                return info.authorName;
            }
        }
        return "";
    });
}

/** A sent draft as a transcript row: this account, at the moment Send was pressed. */
function outgoingInfo(state: OutgoingState, entry: Outgoing): MessageInfo {
    const { selfName, self } = state;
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
        pictures: []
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
export function outgoingState(entry: Outgoing): {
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

/*
 * A send that failed because the network went is tried again when it comes back. Only those: a
 * refusal (a file the server will not take, a room that is gone) would be refused again, and trying it
 * on every reconnect would be a loop with a message in it.
 */
function retryWhenOnline(state: OutgoingState, retry: (entry: Outgoing) => void): void {
    const { win, outgoing } = state;
    watch(
        () => win.ctx.core.reachability.value,
        (reach) => {
            if (reach !== "online") {
                return;
            }
            for (const entry of outgoing.value) {
                if (entry.sending.state === "failed" && entry.sending.offline) {
                    retry(entry);
                }
            }
        }
    );
}

/** Whether this message is drawn in the place of a draft that was already on screen. */
function wasPending(state: OutgoingState, containerId: string): boolean {
    const { win, sentAs, drawnDrafts } = state;
    const entry = win.messages.value.find((row) => row.container.id === containerId);
    const draftId = entry ? sentAs.get(entry.info.messageId) : undefined;
    return draftId !== undefined && drawnDrafts.has(draftId);
}
