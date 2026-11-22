import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import type { OriginOptions } from "../origin.js";
import type { LocalStore } from "../store/store.js";
import { answerJson, offlineError } from "./answers.js";
import type { OriginContext } from "./context.js";
import { pipedFromServer } from "./json-forward.js";
import { copyToChange } from "./queued-writes.js";
import { collect } from "./wire.js";

/**
 * A saved workspace changed with no server (ADRs 0008 and 0042): the patch applied to the copied
 * listing, exactly as the server would apply it, and queued for the server.
 *
 * A module of its own because it carries a mirror of `ViewGroupService.update`, field for field,
 * and the reasons each layout write is or is not taken on offline.
 */

/**
 * A change to a **saved workspace** with no server (ADRs 0008 and 0042).
 *
 * `PATCH /api/view-groups/:id` and nothing else here, because it is the only one of the layout
 * writes whose subject already exists on this machine. Opening a workspace, closing it, renaming
 * it, recolouring it, filing it under a folder: each is a patch of a row the copy is already
 * holding, so the answer is the row with the patch applied and the request goes in the queue.
 *
 * ### Why it is not `server`
 *
 * It was, and the shell had been quietly disagreeing with it since: `state/layout.ts` applies
 * every one of these locally *first* and then sends, because a workspace that waits for a round
 * trip before it opens is a rail that lags the click. So with no server the workspace opened, the
 * window redrew, and a toast said the opposite — "This needs the server" over a thing that had
 * visibly just happened. The classification also disagreed with its own comment in
 * `store/offline.ts`, which has said "and wait" since it was written; `needsServer` does not wait,
 * it refuses.
 *
 * Worse than the toast was what came after it. The patch was lost — nothing wrote it down and
 * nothing held it — so a relaunch still offline read the listing out of the copy and found every
 * workspace exactly as the last pass from the server had left it, with the one that had been
 * closed open again. The copy is updated here for that reason, not for the toast.
 *
 * ### What is deliberately still `server`
 *
 * Creating a saved workspace, deleting one and reordering the rail. A create makes a row that
 * does not exist anywhere yet and a reorder computes a fractional index between two neighbours —
 * both are the server deciding something, rather than a patch of something this machine holds.
 * Nothing is lost by refusing: an *unpinned* workspace never reaches the server at all
 * (`lib/local-view-groups.ts`), so the ordinary "open a new workspace" costs no request offline
 * and never did.
 */
export async function layoutOffline(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    tryServer: boolean
): Promise<boolean> {
    const id = /^\/api\/view-groups\/([^/]+)$/.exec(url.pathname)?.[1];
    if (request.method !== "PATCH" || !id) {
        return false;
    }

    const body = await collect(request);
    // Is the server there? Asked by trying, as everywhere else on this path: a reachable server
    // must always be the one that decides, and must never end up with a patch in a queue instead.
    // Not asked with an invented token, as in `deferIfSend`.
    const server = tryServer ? ctx.options.session.serverUrl() : undefined;
    if (server && (await pipedFromServer(ctx, request, url, response, { body, server, method: "PATCH" }))) {
        return true;
    }

    /*
     * **Every refusal below is written here rather than left to fall through**, which is the
     * discipline `deferIfSend` already follows for the same reason. The route is `outbox` now, so
     * the sentence `whyUnavailable` writes for it is "This was queued and will be sent when there
     * is one" — true of the answer above and a lie about any of these. A route classified as
     * queueable that answers a 503 claiming it queued something is the same fault as a route
     * classified copyable that no walk fetches: the words say wait, and waiting changes nothing.
     */
    const kept = copyToChange(ctx, response);
    if (!kept) {
        return true;
    }
    let patch: Record<string, unknown>;
    try {
        patch = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
    } catch {
        return false;
    }

    const held = heldViewGroups(ctx, kept.store);
    const group = held?.find((candidate) => candidate.id === id);
    if (!held || !group) {
        // The listing was never copied, or it does not name this workspace. Either way this
        // process has nothing to patch and no business inventing a row — and it must not queue
        // one either: a patch of a workspace that may not exist is a 404 saved up for later.
        answerJson(
            ctx,
            response,
            503,
            offlineError("There is no server, and this machine has no copy of that workspace.", {
                copyable: true
            })
        );
        return true;
    }

    patchWorkspaceHere(ctx, url, response, kept, { id, held, group, patch });
    return true;
}

/**
 * The patch applied to the copied listing of saved workspaces and answered with the patched row,
 * and the call queued for the server under the workspace's own id.
 */
function patchWorkspaceHere(
    ctx: OriginContext,
    url: URL,
    response: ServerResponse,
    kept: { store: LocalStore; outbox: NonNullable<OriginOptions["outbox"]> },
    change: {
        id: string;
        held: Record<string, unknown>[];
        group: Record<string, unknown>;
        patch: Record<string, unknown>;
    }
): void {
    const { store, outbox } = kept;
    const { id, held, group, patch } = change;
    applyViewGroupPatch(group, patch);
    store.put("/api/view-groups", {
        status: 200,
        contentType: "application/json",
        body: Buffer.from(JSON.stringify(held))
    });
    outbox.queue.add({
        method: "PATCH",
        path: url.pathname,
        payload: patch,
        label: `Workspace ${group.name}`,
        // Not a container, and the column wants one. The group's own id is the honest value: the
        // queue orders per subject, and two patches of one workspace must go in the order they
        // were made. `Courier` forgets `/api/containers/<id>` after a send, which for this id is
        // a row that does not exist and a delete of nothing.
        containerId: id
    });
    ctx.options.log.debug({ path: url.pathname }, "patched a saved workspace in the copy and queued it");
    answerJson(ctx, response, 200, group);
}

/** The copied listing of saved workspaces, as objects to be patched, or undefined. */
function heldViewGroups(ctx: OriginContext, store: LocalStore): Record<string, unknown>[] | undefined {
    let listing: ReturnType<LocalStore["get"]>;
    try {
        listing = store.get("/api/view-groups");
    } catch (error) {
        ctx.options.log.warn({ err: error }, "the local copy could not be read");
        return undefined;
    }
    if (!listing || listing.status !== 200) {
        return undefined;
    }
    try {
        const parsed: unknown = JSON.parse(listing.body.toString("utf8"));
        return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : undefined;
    } catch {
        return undefined;
    }
}

/**
 * `ViewGroupService.update`'s answer, computed here, over the row the copy is holding.
 *
 * It mirrors the server field for field on purpose, trimming and all, so that the group the shell is
 * handed offline is the group it would have been handed online — and so that the same row is what a
 * relaunch reads back out of the copy before the queue has drained. Fields the patch does not
 * mention are left exactly as they were, which is what a PATCH means.
 *
 * `active` is the one that is not a field. It is an instruction — "stamp this as the one I am
 * looking at" — and `lastActiveAt` is what it writes, which is how `mostRecent` in `state/layout.ts`
 * picks the workspace to restore. Mutates in place: the caller is writing the whole listing back.
 */
function applyViewGroupPatch(group: Record<string, unknown>, patch: Record<string, unknown>): void {
    const now = new Date().toISOString();
    if (typeof patch.name === "string") {
        group.name = patch.name.trim();
    }
    if ("color" in patch) {
        group.color = patch.color;
    }
    if ("icon" in patch) {
        group.icon = patch.icon;
    }
    if (typeof patch.pinned === "boolean") {
        group.pinned = patch.pinned;
    }
    if (typeof patch.open === "boolean") {
        group.open = patch.open;
    }
    if ("folder" in patch) {
        // Empty is not a folder name, as the server has it: a rename that clears the box files the
        // group under nothing rather than under "".
        group.folder = typeof patch.folder === "string" && patch.folder.trim() ? patch.folder.trim() : null;
    }
    if (patch.layout !== undefined) {
        group.layout = patch.layout;
    }
    if (patch.active) {
        group.lastActiveAt = now;
    }
    group.updatedAt = now;
}
