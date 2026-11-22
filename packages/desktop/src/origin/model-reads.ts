import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import { childrenQuerySchema, idSchema, match, type RouteName } from "@note/protocol";
import type { ContainerModel } from "../store/model.js";
import { answeredJson } from "./answers.js";
import type { OriginContext } from "./context.js";

/**
 * Container reads answered from rows (ADR 0135) and the batched reads composed from them (ADR 0059,
 * 0107) — the half of the copy that is not keyed by the URL a read arrived on.
 *
 * A module of its own because these are the reads whose answer is *assembled* here rather than
 * replayed, with one discipline across all of them: a refusal falls through, so this machine never
 * asserts more about the instance than it holds.
 */

/**
 * The routes {@link answerFromModel} can answer, named once so that everything else
 * leaves that method before it touches the database. See the comment on the flush inside it.
 */
const containerRoutes = new Set<RouteName>([
    "container",
    "containerRoots",
    "containerChildren",
    "containerBatch",
    "containerText",
    "containerBlobs",
    "blob",
    "blobSource"
]);

/**
 * Container reads, answered from the model (ADR 0135, superseding the container half of 0041).
 *
 * Every route here used to be `copy`, and each of them was wrong in the same way: the copy is
 * keyed by the URL the shell asked with, and the URL a container read arrives on is decided by
 * the *caller* rather than by the answer. The sidebar pages a level by 200 and three plugin views
 * page the same level by 500; a batch read names its subjects in the query string, so no walk can
 * have fetched a URL any later render asks with; and a listing could only ever be handed back in
 * the pages it happened to be fetched in. Rows have none of those properties.
 *
 * **Every refusal here falls through** rather than answering. That is the whole discipline of the
 * method: `undefined` from the model means "this machine cannot say", the response cache is asked
 * next, and only then does the 503 with `copyable` on it get written. Answering an empty listing,
 * an empty batch or a null blob source instead would be this process asserting something about
 * the instance that it is in no position to know — the same mistake `answerBatched` documents.
 *
 * The query is parsed with the platform's own `childrenQuerySchema`, so the question the model is
 * asked is the question the server would have been asked, defaults and coercions included.
 */
export async function answerFromModel(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    ahead = false,
    /** Only an answer that is the whole of what the server would say (ADR 0135). */
    whole = false
): Promise<boolean> {
    const model = ctx.options.model;
    if (!model || (request.method ?? "GET") !== "GET") {
        return false;
    }
    /*
     * **Settled before it is read, or the model answers with yesterday's level.**
     *
     * The projection batches on a 750 ms timer, because PGlite is single-connection and a write
     * per response would put the database on the critical path of every request the shell makes.
     * That was free while it only fed search — nobody notices an index that is a second behind —
     * and stopped being free the moment it started answering *reads*.
     *
     * What it looked like: a pass finishes, the window reloads, and the sidebar draws the level
     * as it was before the pass, because the rows for it were still in the queue. Measured in
     * `e2e-offline` — the listing was answered 320 ms before the drain that would have put the
     * new container in it — and it is not a test artefact: the walk finishing and the window
     * asking are always this close together, and the response cache never had the problem
     * because `store.put` is synchronous.
     *
     * **After the route is known, not before**, which is the whole of the placement.
     *
     * It was the first thing this method did, and that put a wait on a single-connection database
     * in front of *every* offline GET — a plugin's JavaScript, a blob's bytes, an avatar — none of
     * which this method goes on to answer. With a walk running, those flushes are thousands of
     * queued rows deep and serialised behind each other, so a plugin bundle's dynamic import
     * timed out and the shell reported the plugin as broken. It read as flakiness because it is
     * one: which request lost depended on where the walk had got to, and `e2e-offline` failed a
     * different pair of specs on each run.
     */
    // `match` answers with the route's name and not its parameters; every pattern below puts the
    // id in the fourth segment of the path.
    const route = match("GET", url.pathname);
    if (!containerRoutes.has(route as RouteName)) {
        return false;
    }
    // Not for an answer ahead of the server: the server's answer is on its way to replace it, and a
    // flush behind a catch-up's rows is exactly the wait an early answer exists to avoid.
    // Nor for a whole answer: the rows that keep the copy level are written as they arrive, and
    // what the flush would add is only this window's own earlier reads.
    if (!ahead && !whole) {
        await ctx.options.projection?.flush();
    }
    // The model binds these to `uuid` columns, and PGlite throws on a string that is not one. That
    // throw left this method outside the `try` that guards the store fallback and reached the
    // server's catch-all: a 502 with no offline header, which reads to the shell as the *server*
    // having answered. A malformed id is nothing the model holds, so it is no id at all here and
    // the branch that wanted one falls through like a miss. (`roots` and `batch` put a word in
    // that segment; neither reads `id`.)
    const segment = url.pathname.split("/")[3];
    const id = segment && idSchema.safeParse(segment).success ? segment : undefined;

    const body = await readModel(ctx, model, route as RouteName, id, url, whole);
    return body !== undefined && answeredJson(ctx, response, route, whole ? "whole" : ahead, body);
}

/**
 * What the model says to one container read, or undefined when that is not an answer: a miss, a
 * query the platform would refuse, or — for a whole answer — less than the server would say.
 */
async function readModel(
    ctx: OriginContext,
    model: ContainerModel,
    route: RouteName,
    id: string | undefined,
    url: URL,
    whole: boolean
): Promise<unknown> {
    if (route === "containerRoots") {
        /*
         * The tops of the trees, from rows rather than from the body the last online launch
         * happened to leave in the cache. It was the last container read still keyed by its URL,
         * and it only worked because that URL has no query string — a coincidence, not a design,
         * and one that answered a rename or a new share with whatever was true last time.
         */
        const owner = ctx.options.session.user()?.id;
        const roots = await model.roots(owner);
        // A copy without this account's own root is a young one, or somebody else's (ADR 0135).
        if (whole && !roots.some((root) => root.ownerId === owner)) {
            return undefined;
        }
        return roots.length > 0 ? roots : undefined;
    }
    if (route === "container" && id) {
        return await model.get(id);
    }
    if (route === "containerChildren" && id) {
        const query = childrenQuerySchema.safeParse(Object.fromEntries(url.searchParams));
        if (!query.success) {
            return undefined;
        }
        return await model.children(id, query.data);
    }
    if (route === "containerBatch") {
        const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
        if (!ids.every((each) => idSchema.safeParse(each).success)) {
            return undefined;
        }
        const items = await model.many(ids);
        // An id this copy does not hold may be one it has not been sent yet, rather than one this
        // account may not read — only the server can say which.
        if (whole && items.length < new Set(ids).size) {
            return undefined;
        }
        // Nothing at all is not an answer — see {@link answerBatched}, which says why at length.
        return items.length > 0 ? { items } : undefined;
    }
    if (route === "containerText" && id) {
        return await model.text(id);
    }
    if (route === "containerBlobs" && id) {
        return await model.blobs(id);
    }
    if (route === "blob" && id) {
        // Scoped by the container the shell asked through, exactly as the platform's guard is.
        return await model.blob(id, url.searchParams.get("containerId") ?? undefined);
    }
    return undefined;
}

/**
 * Whether a kept `GET /api/blobs/:id/source` answer can still be given: `null`, or a container
 * this copy holds. Anything unreadable is not an answer.
 */
export async function sourceStillHeld(ctx: OriginContext, body: Buffer): Promise<boolean> {
    let named: unknown;
    try {
        named = (JSON.parse(body.toString("utf8")) as { containerId?: unknown }).containerId;
    } catch {
        return false;
    }
    if (named === null) {
        return true;
    }
    const model = ctx.options.model;
    if (typeof named !== "string" || !idSchema.safeParse(named).success || !model) {
        return false;
    }
    return (await model.get(named)) !== undefined;
}

/**
 * The three reads whose answer is assembled here rather than replayed (ADR 0059, 0107).
 *
 * `batch` and `contents` name their subjects in the query string, so the URL a view asks with is
 * decided at render time and no walk can have fetched it. `content` is the single-container form
 * of the second, and comes from the same place. All three used to be `copy`, which made them an
 * unconditional 503 on a machine holding every row they asked about — a mail's attachment cards
 * and a whole RocketChat conversation, offline, on a complete copy.
 *
 * Returns whether it answered, so the caller falls through to the honest 503 when there is no
 * `containers` — an installation with no local copy — or the route is something else.
 */
export function answerBatched(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    ahead = false,
    /** Only an answer holding every id asked about (ADR 0135). See {@link answerFromModel}. */
    whole = false
): boolean {
    const containers = ctx.options.containers;
    if (!containers || (request.method ?? "GET") !== "GET") {
        return false;
    }
    const route = match("GET", url.pathname);
    // Rows, in full, come from the model and nowhere else: a batch composed from stored answers
    // is only as fresh as the last time each of them was fetched.
    if (whole && route === "containerBatch") {
        return false;
    }
    if (route === "containerBatch" || route === "containerContents") {
        const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
        const answer = route === "containerBatch" ? containers.batch(ids) : containers.contents(ids);
        /*
         * **Nothing at all is not an answer.** A partial one is: the route's own contract is that
         * an id the caller may not read is absent, so a page drawing what this machine has is the
         * shape the shell already handles. But `{ items: [] }` for a set of which *none* is held
         * asserts something this app cannot know — that none of them exist, or that none may be
         * read — when what is true is only that it cannot reach the server. That falls through to
         * the 503, which is the sentence with the right subject in it.
         */
        if (answer.items.length === 0 && ids.length > 0) {
            return false;
        }
        if (whole && answer.items.length < new Set(ids).size) {
            return false;
        }
        ctx.options.log.debug(
            { path: url.pathname, asked: ids.length, found: answer.items.length, ahead },
            "composed a batched read"
        );
        return answeredJson(ctx, response, route, whole ? "whole" : ahead, answer, "this machine's own rows");
    }
    if (route === "containerContent") {
        // `/api/containers/:id/content` — `match` answers with the route's name, not its
        // parameters, and the pattern puts the id in the fourth segment.
        const id = url.pathname.split("/")[3];
        const text = id === undefined ? undefined : containers.content(id);
        if (text === undefined) {
            return false;
        }
        return answeredJson(ctx, response, route, whole ? "whole" : ahead, { text }, "this machine's own rows");
    }
    return false;
}
