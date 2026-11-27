import { logger } from "@/lib/logger";
import { capturesOpen } from "@/state/container-types";
import { listChildrenPage } from "@/state/containers/levels";
import { findContainer, loadAncestors } from "@/state/containers/lookup";
import { prioritisePluginFor } from "@/state/plugins/loader";

/**
 * **What a notification is about, made ready before it is tapped** (2026-11-27).
 *
 * "When receiving a notification, the affected container should be downloaded so it is there when
 * the notification is clicked — there is some delay." The open-trace exports showed where that delay
 * was: the container's row looked up, its ancestors walked (up to 0.8 s on the phone), the plugin that
 * draws it loaded, and for a chat message the room's newest page read. None of those need the tap,
 * so they are asked for when the notification arrives, quietly, one notification at a time.
 *
 * What it buys depends on where the window runs. Everywhere, the row and its ancestors land in the
 * shell's store and the plugin's code is loaded, so the open skips straight to drawing. In the desktop
 * and Android app the reads also go through this machine's copy, which keeps the answers, so the
 * room's page is read from the phone rather than the network when the tap comes.
 *
 * Only while a window is running; an Android app asleep in the background is woken by the push, not
 * by this.
 */

/** A notification about the same thing again within this long is not prefetched again. */
const againAfterMs = 60_000;
/** Out of the way of the frame that announced the notification. */
const settleMs = 500;
/** The page a room is opened on: the newest messages, as the conversation asks for them (`PAGE`). */
const roomPage = { limit: 50, dir: "desc" } as const;

const warmedAt = new Map<string, number>();
let queue: Promise<void> = Promise.resolve();

/** Prefetches what opening `containerId` will need, after the current one; at most once a minute per id. */
export function prefetchNotified(containerId: string): void {
    const now = Date.now();
    if ((warmedAt.get(containerId) ?? 0) > now - againAfterMs) {
        return;
    }
    warmedAt.set(containerId, now);
    queue = queue
        .then(() => new Promise((resolve) => setTimeout(resolve, settleMs)))
        .then(() => warm(containerId))
        .catch((error: unknown) => logger.debug("could not prefetch what a notification is about", error));
}

/**
 * The open's own questions, asked early: the row, the ancestors, the plugin for it and for whatever
 * captures its opening (ADR 0028), and — for a chat message — its room's newest page, asked exactly as
 * the conversation asks it so the same answer serves both.
 */
async function warm(containerId: string): Promise<void> {
    const container = await findContainer(containerId);
    if (!container) {
        return;
    }
    const path = await loadAncestors(containerId);
    prioritisePluginFor(container.type);
    prioritisePluginFor(path.find((entry) => capturesOpen(entry.type))?.type);
    if (container.type === "rocketchat-message" && container.parentId) {
        await listChildrenPage(container.parentId, roomPage);
    }
}
