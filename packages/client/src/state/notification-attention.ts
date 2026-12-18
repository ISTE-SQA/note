import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import { containersById } from "@/state/containers";
import { onScreenContainerIds } from "@/state/layout";
import { markRead, notifications } from "@/state/notifications";
import type { Notification } from "@note/protocol";
import { ref, watch, type Ref } from "vue";

/**
 * Whether the person is looking at what a notification is about, which decides two things: a desktop
 * notification about it says nothing they cannot already see, and one the workflow marked
 * read-when-opened is read.
 *
 * **Looking means this window is in front.** A minimised app, a hidden tab or a window behind another
 * application has the room "open" and nobody reading it, and a notification that stayed quiet then
 * would be the one that mattered.
 *
 * **What it is about is on screen when it or its parent is.** A chat message is read in its room, a
 * mail in its thread, and neither is ever a tab of its own: the tab in front shows the room, or — in
 * a chat client — reports the room it is presenting (`ctx.ui.showing`).
 *
 * **A folder is not a parent that shows what is in it** (ADR 0235). A folder in front lists its
 * children by title; nobody has read a document, or the question waiting in an agent chat, by seeing
 * its row there. So a parent counts unless it is a `directory`.
 */

function isInFront(): boolean {
    return typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();
}

const inFront: Ref<boolean> = ref(isInFront());

if (typeof window !== "undefined") {
    const update = (): void => {
        inFront.value = isInFront();
    };
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
}

/** Parents already looked up, including the null of a container this account cannot read. */
const parents = new Map<string, string | null>();

async function parentsOf(ids: readonly string[]): Promise<Map<string, string | null>> {
    const missing = ids.filter((id) => !parents.has(id) && !containersById.has(id));
    if (missing.length > 0) {
        try {
            const found = await api.getContainers(missing);
            for (const id of missing) {
                parents.set(id, found.get(id)?.parentId ?? null);
            }
        } catch (error) {
            // Not remembered: a network that failed says nothing about where a container lives.
            logger.debug("could not look up what a notification is about", error);
        }
    }
    return new Map(ids.map((id) => [id, containersById.get(id)?.parentId ?? parents.get(id) ?? null]));
}

/** Types of containers already looked up, for the parents that are on screen. */
const types = new Map<string, string | null>();

/** Which of these containers are folders. A container nobody can look up is not counted as one. */
async function foldersAmong(ids: readonly string[]): Promise<Set<string>> {
    const missing = ids.filter((id) => !types.has(id) && !containersById.has(id));
    if (missing.length > 0) {
        try {
            const found = await api.getContainers(missing);
            for (const id of missing) {
                types.set(id, found.get(id)?.type ?? null);
            }
        } catch (error) {
            logger.debug("could not look up the folder a notification is in", error);
        }
    }
    return new Set(ids.filter((id) => (containersById.get(id)?.type ?? types.get(id)) === "directory"));
}

/** The notifications among these whose container, or its parent, is on screen in a window in front. */
async function onScreen(candidates: readonly Notification[]): Promise<Notification[]> {
    const about = candidates.filter((notification) => notification.containerId !== null);
    if (!inFront.value || about.length === 0) {
        return [];
    }
    const parentOf = await parentsOf(about.map((notification) => notification.containerId!));
    const shown = onScreenContainerIds.value;
    const shownParents = [...parentOf.values()].filter(
        (parent): parent is string => parent !== null && shown.has(parent)
    );
    const folders = await foldersAmong([...new Set(shownParents)]);
    return about.filter((notification) => {
        const parent = parentOf.get(notification.containerId!) ?? null;
        const inParent = parent !== null && shown.has(parent) && !folders.has(parent);
        return inFront.value && (shown.has(notification.containerId!) || inParent);
    });
}

/**
 * How long a desktop notification waits, when the window is in front, before deciding whether it is
 * worth saying. Long enough for the room a message arrived in to be reported on screen, short enough
 * that a notification that is shown is not late.
 */
const HOLD_MS = 1000;

/**
 * How long a notification waits everywhere else — a window behind another, a minimised app, a phone
 * in a pocket — before it is said out loud, in case it is read somewhere in the meantime.
 *
 * Every device used to say it at once, and a notification read on another one was taken back
 * afterwards (`notificationsRead` closes the toast). Taken back is not unsaid: a message arriving in
 * the room somebody had open on their laptop still rang the phone, half a chime before the read
 * reached it. The device being read on marks it read the moment its room is in front
 * (`readWhenOpened`), well inside this, so the others never ring. The same wait holds a phone's push
 * on the server (`PushService`, `PUSH_GRACE_MS`), which is the path when the app is not open at all.
 */
export const GRACE_MS = 3000;

/**
 * Says a notification out loud unless it has been dealt with by the time it would be: read or
 * dismissed on any device, or — in a window in front — its subject on screen here.
 */
export async function announceUnlessSeen(notification: Notification, announce: () => void): Promise<void> {
    const looking = inFront.value && notification.containerId !== null;
    await new Promise((resolve) => setTimeout(resolve, looking ? HOLD_MS : GRACE_MS));
    if (!stillUnread(notification.id)) {
        return;
    }
    if (looking && (await onScreen([notification])).length > 0) {
        return;
    }
    announce();
}

/**
 * Whether a notification is still waiting to be read, as this window now holds the list: it arrived in
 * it before it was announced, and leaves it only when it is dismissed or the list is cleared.
 */
function stillUnread(id: string): boolean {
    const current = notifications.value.find((notification) => notification.id === id);
    return current !== undefined && current.readAt === null;
}

/**
 * Marks read, as they come on screen, the notifications whose workflow asked for it — a chat message
 * the moment its room is in front of somebody. Asked again whenever the list, what is on screen or
 * the window's place changes, once for a burst. Returns the stop.
 *
 * **Only while the socket is open, and once per id until it reopens.** A failed read puts the rows
 * back as they were, which is a change to the list, which asked again — so offline, with a room open,
 * this was a request and a "Could not mark that as read" toast every 300 ms for as long as the
 * network was gone. The read is not the person's own gesture, so a failure is logged and not shown;
 * and the reconnect that ends the outage is what tries again, because it also refetches the list.
 */
export function readWhenOpened(): () => void {
    let soon: ReturnType<typeof setTimeout> | undefined;
    /** Ids a read has already failed for since the socket last opened. */
    const refused = new Set<string>();
    const check = async (): Promise<void> => {
        if (connection.state.value !== "open") {
            return;
        }
        const waiting = notifications.value.filter(
            (notification) =>
                notification.readAt === null && notification.readWhenOpened === true && !refused.has(notification.id)
        );
        const seen = await onScreen(waiting);
        if (seen.length > 0) {
            const ids = seen.map((notification) => notification.id);
            if (!(await markRead(ids, { quiet: true }))) {
                ids.forEach((id) => refused.add(id));
            }
        }
    };
    const stop = watch(
        [notifications, onScreenContainerIds, inFront, connection.state],
        (_now, before) => {
            if (connection.state.value === "open" && before?.[3] !== "open") {
                refused.clear();
            }
            clearTimeout(soon);
            soon = setTimeout(() => void check(), 300);
        },
        { immediate: true }
    );
    return () => {
        stop();
        clearTimeout(soon);
    };
}
