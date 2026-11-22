/**
 * Everything in the notification store that takes the person somewhere: a row clicked in the centre,
 * the desktop app's toast clicked elsewhere, a button on a notification — with the open trace each
 * one starts and the focus hand-back the centre asks about as it closes.
 */
import { logger } from "@/lib/logger";
import { finishOpenTrace, openMark, startOpenTrace } from "@/lib/open-trace";
import type { Reading } from "@/state/notifications/reading";
import type { NotificationNotice, NotificationStore, StoreCore } from "@/state/notifications/store-core";
import type { Mutations } from "@/state/notifications/writes";
import type { Notification, NotificationAction } from "@note/protocol";

type Opening = Pick<NotificationStore, "takeFocusBack" | "openNotification" | "activate" | "runAction">;

/** What the opening steps share: the store, its reads, its `markRead`, and the one flag they keep. */
interface OpeningState {
    readonly core: StoreCore;
    readonly reading: Reading;
    readonly markRead: Mutations["markRead"];
    /**
     * Set while the centre is closing because a row opened something.
     *
     * Closing a popover returns focus to its trigger, and here that is the wrong place: the bell took
     * focus a moment after the opened container had been revealed, and a card the calendar had just
     * put up for the event read that as focus leaving it and shut — the popup "for a split second".
     */
    openedSomething: boolean;
}

/**
 * Opens what a notification is about, marks it read and closes the centre. `traced` when the open
 * trace is already running.
 */
async function openRow(state: OpeningState, notification: Notification, traced = false): Promise<void> {
    const { centreOpen } = state.core;
    void state.markRead([notification.id]);
    state.openedSomething = centreOpen.value && notification.containerId !== null;
    centreOpen.value = false;
    if (notification.containerId === null) {
        return;
    }
    if (!traced) {
        startOpenTrace("list", notification.containerId);
    }
    openMark("notification", {
        source: notification.source,
        kind: notification.kind,
        containerId: notification.containerId
    });
    await navigateTo(state.core, notification.containerId);
}

/** Asks the store's `open` for the container; a failure ends the open trace and is reported. */
async function navigateTo(core: StoreCore, containerId: string): Promise<void> {
    try {
        await core.options.open?.(containerId);
        openMark("navigated");
    } catch (error) {
        finishOpenTrace("failed", String(error));
        // A notification outlives the thing it is about: the container may have been deleted, or
        // the grant that made it readable withdrawn. Either way this is a message, not a crash.
        core.report("That container is no longer available", error);
    }
}

/**
 * A notification clicked somewhere that is not this list — the desktop app's toast (ADR 0053).
 *
 * The row is almost always held: the toast exists because the frame that created it arrived here
 * a moment earlier. Almost, and not always — a reload, or a reconnect that trimmed the list past
 * it, and the app's collapsed "several arrived at once" toast, which carries no id on purpose. All
 * three end in the centre being opened, which is the honest answer to "show me": the list is
 * right there and the row is in it.
 */
async function activateById(state: OpeningState, id: string, containerId?: string): Promise<void> {
    const { core, reading, markRead } = state;
    const { items, centreOpen, enabled } = core;
    startOpenTrace("system", containerId ?? "");
    const find = (): Notification | undefined => items.value.find((item) => item.id === id);
    let held = find();
    if (!held && id !== "" && containerId) {
        // The app said where it points (Android, 2026-10-15), so there is nothing the list would
        // add but a round trip — the first after the phone wakes, and the slowest step of the
        // first slow open anybody exported (4.4 s of 7.6). Opened as the row would have been;
        // the list catches up on its own.
        void markRead([id]);
        centreOpen.value = false;
        openMark("notification", { containerId, held: false });
        await navigateTo(core, containerId);
        return;
    }
    if (!held && id !== "" && enabled()) {
        // Worth one fetch before giving up on it: this is a person asking to be taken somewhere,
        // and the page they are asking about is the first one.
        openMark("refreshing list");
        await reading.refresh();
        openMark("list refreshed");
        held = find();
    }
    if (held) {
        await openRow(state, held, true);
        return;
    }
    finishOpenTrace("failed", "not in the list");
    centreOpen.value = true;
    await reading.ensureLoaded();
}

/**
 * Runs a button on a notification.
 *
 * `open` is the only kind the shell can honour by itself, and it honours it by navigating. Every
 * other kind belongs to the plugin that emitted the notification, and the shell has no way to hand
 * it back: there is no channel from a notification action into a plugin's code, and inventing one
 * here would mean pretending the button did something. So a notification that names a container is
 * opened — the best the shell knows — and the user is told the action itself did not run.
 */
async function runRowAction(
    state: OpeningState,
    notification: Notification,
    action: NotificationAction
): Promise<void> {
    const { core, markRead } = state;
    if (notification.containerId === null) {
        // Nothing to navigate to, and no way to run the plugin's own action: say so rather than
        // letting the button look like it worked.
        logger.warn(`cannot run the "${action.kind}" action of a notification about no container`);
        noticeNothingToOpen(core.notice, notification, action);
        void markRead([notification.id]);
        return;
    }
    if (action.kind !== "open") {
        logger.warn(`no handler for the "${action.kind}" notification action from ${notification.source}`);
        core.notice(`Only ${notification.source} can run “${action.label}”`, {
            description: "Opening what the notification is about instead — the shell cannot run a plugin's action.",
            info: true
        });
    }
    await openRow(state, notification);
}

/** Everything that takes the person somewhere: a row clicked here, a toast clicked elsewhere, a button. */
export function createOpening(core: StoreCore, reading: Reading, markRead: Mutations["markRead"]): Opening {
    const state: OpeningState = { core, reading, markRead, openedSomething: false };

    function takeFocusBack(): boolean {
        const answer = !state.openedSomething;
        state.openedSomething = false;
        return answer;
    }

    return {
        takeFocusBack,
        openNotification: (notification: Notification, traced = false) => openRow(state, notification, traced),
        activate: (id: string, containerId?: string) => activateById(state, id, containerId),
        runAction: (notification: Notification, action: NotificationAction) => runRowAction(state, notification, action)
    };
}

/** What {@link NotificationStore.runAction} says about a notification that names no container. */
function noticeNothingToOpen(notice: NotificationNotice, notification: Notification, action: NotificationAction): void {
    notice(
        action.kind === "open" ? "There is nothing to open" : `Only ${notification.source} can run “${action.label}”`,
        {
            description:
                action.kind === "open"
                    ? "This notification is about the instance rather than about a container."
                    : "This shell cannot pass an action back to the plugin that sent it.",
            info: true
        }
    );
}
