import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import type { OriginOptions } from "../origin.js";
import type { LocalStore } from "../store/store.js";
import { answerJson, offlineError } from "./answers.js";
import type { OriginContext } from "./context.js";
import { offlineHeader } from "./headers.js";
import { pipedFromServer } from "./json-forward.js";
import { collect } from "./wire.js";

/**
 * Writes that wait in the outbox when there is no server (ADR 0042): a plugin call its plugin
 * declared deferrable, and the copy and queue every other change made with no server goes into.
 *
 * A module of its own because the outbox is the promise behind every 202 and every "queued" this
 * machine gives, and the rules for when it may make that promise — the server tried first, never
 * with an invented token, never for a machine that keeps no copy — are the same rules for all of them.
 */

/**
 * Takes a plugin call that cannot be made now and puts it in the outbox, if it is one of the
 * few that may wait.
 *
 * The reach into the body is the one place this proxy reads what it is forwarding, and it is
 * unavoidable: the action's name is in the body, and the action's name is the whole question.
 * Only for `POST /api/plugins/:id/rpc`, only when the request could not be made, and only for an
 * action the plugin declared deferrable.
 */
export async function deferIfSend(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    tryServer: boolean
): Promise<boolean> {
    const outbox = ctx.options.outbox;
    const match = /^\/api\/plugins\/([^/]+)\/rpc$/.exec(url.pathname);
    if (!outbox || !match || request.method !== "POST") {
        return false;
    }

    const body = await collect(request);
    let parsed: { containerId?: unknown; action?: unknown; payload?: unknown };
    try {
        parsed = JSON.parse(body.toString("utf8")) as typeof parsed;
    } catch {
        return false;
    }
    const { containerId, action } = parsed;
    if (typeof containerId !== "string" || typeof action !== "string") {
        return false;
    }

    // Is the server there? Asked by trying, because there is no other way to know and because a
    // reachable server must never end up with a send sitting in a queue instead.
    // Not asked at all when the window holds a token this process invented: that token must never
    // leave this machine, and a request carrying one is offline by definition (ADR 0002).
    //
    // **And not before the files it names** (ADR 0227). A send carrying a picture this machine
    // took a moment ago is read by a service on the server, which needs the bytes there; so the
    // upload goes first, now, and a call it could not go ahead of is not made. With no server the
    // send is queued, which puts it behind the upload in the outbox's own order.
    const uploads = ctx.options.uploads;
    const named = uploads?.namedIn(body.toString("utf8")) ?? [];
    const ahead = named.length === 0 || (tryServer && (await uploads!.deliver(named)));
    const server = tryServer && ahead ? ctx.options.session.serverUrl() : undefined;
    // Fell through to the outbox below when it could not be made.
    if (server && (await pipedFromServer(ctx, request, url, response, { body, server }))) {
        return true;
    }

    if (!outbox.deferrable(match[1]!, action)) {
        answerJson(
            ctx,
            response,
            503,
            offlineError("This needs the server, and this machine cannot reach it.", { copyable: false })
        );
        return true;
    }

    const item = outbox.queue.add({
        method: "POST",
        path: url.pathname,
        payload: parsed,
        label: action === "send" ? "Message" : action,
        containerId
    });
    // 202, not 200: it has been accepted and has not happened. The shell shows "waiting to send"
    // rather than "sent", which is the difference the person needs.
    response.writeHead(202, { "content-type": "application/json", [offlineHeader]: "1" });
    response.end(JSON.stringify({ result: { queued: true, id: item.id, queuedAt: item.queuedAt } }));
    return true;
}

/**
 * The copy and the queue a change made with no server goes into. Undefined once it has answered
 * the 503 that says this machine keeps no copy to change.
 */
export function copyToChange(
    ctx: OriginContext,
    response: ServerResponse
): { store: LocalStore; outbox: NonNullable<OriginOptions["outbox"]> } | undefined {
    const store = ctx.options.store;
    const outbox = ctx.options.outbox;
    if (!store || !outbox || ctx.options.session.policy().mode === "nothing") {
        // This machine keeps nothing (ADR 0041), so there is no listing to patch and no queue to
        // put the patch in. Not copyable: turning the setting on would change it, waiting will not.
        answerJson(
            ctx,
            response,
            503,
            offlineError("There is no server, and this machine is not keeping a copy to change.", {
                copyable: false
            })
        );
        return undefined;
    }
    return { store, outbox };
}
