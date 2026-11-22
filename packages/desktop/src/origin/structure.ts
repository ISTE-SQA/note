import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import { decodeBase64, updateContainerRequestSchema } from "@note/protocol";
import type { OfflineContainers } from "../store/containers.js";
import { answerJson, offlineError } from "./answers.js";
import type { OriginContext } from "./context.js";
import { offlineHeader } from "./headers.js";
import { forwardJson } from "./json-forward.js";
import { pipeJson, collect } from "./wire.js";

/**
 * Structure with no server (ADR 0042): making, renaming, moving and deleting a container — the four
 * routes the sidebar uses — tried against the server first and answered from the copy only when
 * there is nothing to try, plus letting go of a container the server says is not there.
 *
 * A module of its own because it is one family of handlers over `OfflineContainers`, each the same
 * shape: the body read, the server asked, and the copy changed only on the way out.
 */

/**
 * A structural change with no server.
 *
 * The four routes the sidebar uses, and nothing else. Each is attempted against the network
 * first, because a reachable server must always be the one that decides; only a request that
 * could not be made at all is answered from here.
 */
export async function structureOffline(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    tryServer: boolean
): Promise<boolean> {
    const containers = ctx.options.containers;
    if (!containers) {
        return false;
    }
    const method = request.method ?? "GET";
    const create = method === "POST" && url.pathname === "/api/containers";
    const single = /^\/api\/containers\/([0-9a-fA-F-]{36})(\/move)?$/.exec(url.pathname);
    const update = method === "PATCH" && single && !single[2];
    const move = method === "POST" && single && single[2];
    const remove = method === "DELETE" && single && !single[2];
    if (!create && !update && !move && !remove) {
        return false;
    }

    const body = method === "DELETE" ? Buffer.alloc(0) : await collect(request);
    // Not asked with an invented token, as in `deferIfSend`.
    const server = tryServer ? ctx.options.session.serverUrl() : undefined;
    if (server && (await structureFromServer(ctx, request, url, response, { body, server, method, single }))) {
        return true;
    }

    let parsed: Record<string, unknown> = {};
    if (body.length > 0) {
        try {
            parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
        } catch {
            return false;
        }
    }

    if (create) {
        return createOffline(ctx, containers, parsed, response);
    }
    const containerId = single![1]!;
    if (update) {
        return updateOffline(ctx, containers, containerId, parsed, response);
    }
    if (move) {
        return moveOffline(ctx, containers, containerId, parsed, response);
    }
    await removeOffline(ctx, containers, containerId, response);
    return true;
}

/**
 * A structural change put to the server, whose answer is the window's; a 404 for a container
 * this copy holds lets go of it. False when there was no server to put it to.
 */
async function structureFromServer(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    ask: { body: Buffer; server: string; method: string; single: RegExpExecArray | null }
): Promise<boolean> {
    const { body, server, method, single } = ask;
    let forwarded: Response | undefined;
    try {
        forwarded = await forwardJson(ctx, request, url, body, server, method);
    } catch {
        // No server. Answered below, from what this machine has.
    }
    if (forwarded) {
        if (forwarded.status === 404 && single) {
            forgetGone(ctx, single[1]!);
        }
        await pipeJson(forwarded, response);
        return true;
    }
    return false;
}

/** A container made with no server, out of the create request's body. False when it is not one. */
async function createOffline(
    ctx: OriginContext,
    containers: OfflineContainers,
    parsed: Record<string, unknown>,
    response: ServerResponse
): Promise<boolean> {
    const parentId = parsed.parentId;
    const type = parsed.type;
    if (typeof parentId !== "string" || typeof type !== "string") {
        return false;
    }
    const made = await containers.create({
        type,
        parentId,
        title: typeof parsed.title === "string" ? parsed.title : "",
        icon: typeof parsed.icon === "string" ? parsed.icon : null,
        crdt: typeof parsed.crdt === "string" ? decodeBase64(parsed.crdt) : undefined
    });
    answerJson(ctx, response, 200, made);
    return true;
}

/** A container's patch applied to the copy with no server. False when the body is not a patch. */
async function updateOffline(
    ctx: OriginContext,
    containers: OfflineContainers,
    containerId: string,
    parsed: Record<string, unknown>,
    response: ServerResponse
): Promise<boolean> {
    const patch = updateContainerRequestSchema.safeParse(parsed);
    if (!patch.success) {
        return false;
    }
    const changed = await containers.update(containerId, patch.data);
    answerJson(
        ctx,
        response,
        changed ? 200 : 503,
        changed ?? offlineError("This machine has no copy of that container.", { copyable: true })
    );
    return true;
}

/** A container moved in the copy with no server. False when the body names no parent. */
async function moveOffline(
    ctx: OriginContext,
    containers: OfflineContainers,
    containerId: string,
    parsed: Record<string, unknown>,
    response: ServerResponse
): Promise<boolean> {
    const parentId = parsed.parentId;
    if (typeof parentId !== "string") {
        return false;
    }
    const moved = await containers.move(
        containerId,
        parentId,
        typeof parsed.index === "number" ? parsed.index : undefined
    );
    answerJson(
        ctx,
        response,
        moved ? 200 : 503,
        moved ?? offlineError("That move needs the server.", { copyable: false })
    );
    return true;
}

/** A container deleted from the copy with no server. */
async function removeOffline(
    ctx: OriginContext,
    containers: OfflineContainers,
    containerId: string,
    response: ServerResponse
): Promise<void> {
    // Delete answers 204, as the platform's route does.
    const gone = await containers.remove(containerId);
    if (gone) {
        response.writeHead(204, { [offlineHeader]: "1" });
        response.end();
    } else {
        answerJson(ctx, response, 503, offlineError("This machine has no copy of that container.", { copyable: true }));
    }
}

/**
 * **The server says a container this copy holds is not there**, so the copy stops holding it.
 *
 * Every other way a container leaves the copy is the server announcing it — a pushed deletion, a
 * batch that leaves it out — and a container whose going was never announced to this machine had
 * no way out at all. The windows read the copy, so it went on being listed; a write to it was
 * forwarded and answered 404, and the copy carried on regardless. A chat room is where that showed
 * (2026-11-06): its composer bound to a draft the server had already taken away, every keystroke
 * was refused, Back deleted it with a 404, and the next visit bound to it again. That room stayed
 * broken, permanently, while every other room worked.
 *
 * **Not while this machine still owes the server something for it.** A container made here waits in
 * the outbox for its create, and until that goes the server's 404 means "not yet", not "never".
 */
function forgetGone(ctx: OriginContext, containerId: string): void {
    const queue = ctx.options.outbox?.queue;
    if (queue?.pending().some((item) => item.containerId === containerId)) {
        return;
    }
    if (ctx.options.forget) {
        ctx.options.log.info({ containerId }, "the server has no such container; the copy lets go of it");
        ctx.options.forget(containerId);
    }
}
