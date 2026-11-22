import { upstreamHitSchema, type UpstreamHit } from "@note/protocol";
import { badRequest, forbidden, notFound } from "../http/errors.js";
import type { AclService } from "./acl.js";
import type { ContainerService } from "./service.js";
import type { PluginRegistry } from "../plugins/registry.js";
import type { Logger } from "../logger.js";

/**
 * Asking a mirror what it has **not** fetched (ADR 0062).
 *
 * The platform's index answers "what is in this instance", which for a mail account or a chat server
 * is a strict subset of what a person means when they search it: the mirrors are bounded on purpose
 * (§7.7 — there is never a sync-all path), so the mail from March is on somebody else's server,
 * findable there in one round trip and invisible here.
 *
 * This is the second door. It is modelled line for line on `TextProjectionService.fromService`
 * (ADR 0036), because the shape of the problem is the same one: the browser cannot reach an external
 * origin (D4), the credentials belong to the plugin's service and nothing else (ADR 0010), and so the
 * platform is what checks the caller's permission and forwards.
 *
 * ### What this holds and what it delegates
 *
 * **The bounds are the platform's.** How many hits may come back and how big a snippet may be are
 * enforced here; how long the call may take is the plugin registry's own RPC timeout, which is what
 * every other service call is already bounded by. A service that ignores any of them has its answer
 * *trimmed* rather than trusted, because the thing on the other end of a mirror is somebody else's
 * software and the whole reason this file exists is that we do not control it.
 *
 * **The meaning is the plugin's.** `locator` is never read here. What an IMAP UID or a RocketChat
 * message id means is the mail plugin's business and the chat plugin's business, exactly as
 * `ContainerSearchHit.locator` is (ADR 0059).
 *
 * ### The two operations, and why they are two
 *
 * `search` reads and writes nothing. `mirror` writes exactly one container. Folding them together —
 * mirroring each hit as it is found — would make *typing into a search box* file mail into the tree,
 * which is a side effect nobody asked for and is unbounded besides.
 */

export const searchAction = "container.search";
export const mirrorAction = "container.mirror";

/**
 * How many hits the platform will pass on, whatever a service answers with.
 *
 * The query's own `limit` is what the caller asked for; this is the ceiling on the answer. They are
 * different numbers because they protect against different things — the first is a request, the
 * second is a service that misreads it or a mirror that pages badly.
 */
const maxHits = 50;

export interface UpstreamSearchDeps {
    acl: AclService;
    containers: ContainerService;
    plugins: PluginRegistry;
    /**
     * Whether this instance permits reaching out at all (ADR 0062). Asked on every call, not held.
     *
     * A function rather than a boolean so the switch can be turned off and *be* off, without a
     * restart and without this file knowing where the answer is stored.
     */
    allowed: () => Promise<boolean>;
    log: Logger;
}

/** Asks the plugin behind a mirrored container what its upstream has that this instance has not fetched. */
export class UpstreamSearchService {
    constructor(private readonly deps: UpstreamSearchDeps) {}

    /**
     * What the upstream behind this container says it has.
     *
     * `view`, because this reads. The permission is resolved through the one guard everything else
     * reads through — a container the caller may not see answers exactly as it would to any other
     * unauthorised read, rather than leaking its existence by the shape of a different error.
     */
    async search(
        userId: string,
        containerId: string,
        query: { q: string; limit: number }
    ): Promise<{ hits: UpstreamHit[]; truncated: boolean }> {
        /**
         * **The instance's own answer, before anybody's permission** (ADR 0062).
         *
         * Deliberately ahead of `reachable`: whether this deployment talks to other people's servers
         * is not a fact about this container or this caller, and a refusal that depended on either
         * would be a slower way of saying the same thing on some containers and a different thing on
         * others. It is also the honest order — there is no point resolving a permission for a call
         * that is not going to be made.
         *
         * Here rather than in the route because the route is not the only door: the agent's
         * `search_upstream` calls this method directly, and a switch enforced in the HTTP layer would
         * be a switch the agent walks past. This is the one place both go through.
         */
        if (!(await this.deps.allowed())) {
            throw forbidden("This instance does not search the systems its mirrors stand for");
        }
        const { container, pluginId } = await this.reachable(userId, containerId, "view");

        const answer = await this.deps.plugins.callBackend(pluginId, {
            containerId,
            containerType: container.type,
            userId,
            action: searchAction,
            permission: "view",
            payload: { q: query.q, limit: Math.min(query.limit, maxHits) }
        });

        return readHits(answer, this.deps.log);
    }

    /**
     * Makes one upstream thing a container, and answers with what to open.
     *
     * **`edit`, not `view`.** This writes into the tree: it files a copy of somebody's mail where
     * their mailbox lives, and a reader who may not change that mailbox may not cause that. The
     * asymmetry with {@link search} is deliberate and is the whole reason these are two operations.
     *
     * The service does the writing, through the platform, with its own token and the ordinary
     * container API (ADR 0010) — so what lands is indexed, ACL'd and shaped exactly like what the
     * mirror's own pass would have written, because it goes through the same writer.
     */
    async mirror(
        userId: string,
        containerId: string,
        request: { locator: unknown; upstreamId?: string }
    ): Promise<{
        containerId: string;
    }> {
        const { container, pluginId } = await this.reachable(userId, containerId, "edit");

        const answer = await this.deps.plugins.callBackend(pluginId, {
            containerId,
            containerType: container.type,
            userId,
            action: mirrorAction,
            permission: "edit",
            payload: { locator: request.locator, ...(request.upstreamId && { upstreamId: request.upstreamId }) }
        });

        const mirrored = readMirrored(answer);
        if (!mirrored) {
            // The message was deleted upstream between the search and the click, the account's
            // password changed, the server is down. All of them mean the same thing to the reader and
            // none of them is a container to open.
            throw notFound("That is no longer available on the server it came from");
        }
        return { containerId: mirrored };
    }

    // --- internals --------------------------------------------------------------------------------

    /** The container, checked, plus the plugin that owns its type — or the reason there is nobody to ask. */
    private async reachable(
        userId: string,
        containerId: string,
        level: "view" | "edit"
    ): Promise<{ container: { id: string; type: string }; pluginId: string }> {
        // `get` already requires `view`, which is the whole check for a search. A mirror needs more,
        // and asking for it here rather than at the call site keeps "who may do this" in one place.
        const container = await this.deps.containers.get(userId, containerId);
        if (level === "edit") {
            await this.deps.acl.require(userId, containerId, "edit");
        }
        const pluginId = container.pluginId;
        if (!pluginId || pluginId === "note.core") {
            // A directory, a document, a table: types the platform owns outright. There is no upstream
            // behind them and there is nothing to ask, which is a different answer from "it failed".
            throw badRequest("That container has no upstream to search");
        }
        return { container: { id: container.id, type: container.type }, pluginId };
    }
}

/**
 * What a service is allowed to answer a search with, and what happens to the rest.
 *
 * Every hit is parsed, and one that does not parse is **dropped rather than failing the answer**: a
 * mirror that returns nine good rows and one with a missing title should show nine, not nothing. The
 * count is bounded here as well as in the request, because the request is a number we sent and this
 * is a number somebody else chose.
 */
function readHits(answer: unknown, log: Logger): { hits: UpstreamHit[]; truncated: boolean } {
    if (typeof answer !== "object" || answer === null) {
        return { hits: [], truncated: false };
    }
    const record = answer as { hits?: unknown; truncated?: unknown };
    const raw = Array.isArray(record.hits) ? record.hits : [];
    const hits: UpstreamHit[] = [];
    let dropped = 0;
    for (const candidate of raw.slice(0, maxHits)) {
        const parsed = upstreamHitSchema.safeParse(candidate);
        if (parsed.success) {
            hits.push(parsed.data);
        } else {
            dropped += 1;
        }
    }
    if (dropped > 0) {
        log.warn({ dropped }, "a plugin service answered a search with rows that are not hits");
    }
    // Truncated if the service said so, or if it answered with more than the platform will carry —
    // which is the same fact from the other side, and a reader who is shown fifty of eighty rows must
    // not be told that eighty is fifty.
    return { hits, truncated: record.truncated === true || raw.length > maxHits };
}

/** `{ containerId }`, and nothing else counts — an id-shaped string is not proof of a container. */
function readMirrored(answer: unknown): string | undefined {
    if (typeof answer !== "object" || answer === null) {
        return undefined;
    }
    const id = (answer as { containerId?: unknown }).containerId;
    return typeof id === "string" && id.length > 0 ? id : undefined;
}
