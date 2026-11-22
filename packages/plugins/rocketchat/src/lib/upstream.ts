import type { ContainerContext, ContainerSearchHit, ContainerSearchRequest } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { readMessage } from "./config";
import type { ChatNavigator } from "./navigators";

/**
 * Searching the chat server itself, past what has been mirrored (ADR 0062).
 *
 * A room's history arrives a page at a time and only when somebody asks for it (§7.7), so what the
 * platform's index holds is what people have read — and a company's RocketChat is years deeper than
 * that. `chat.search` reaches the rest in one request per room, and this is how the panel gets there:
 * `ctx.containers.searchUpstream` goes to the platform, which forwards to this plugin's own service,
 * which is the only thing holding the credential (ADR 0010).
 *
 * A hit that comes back is **not a container**. It has never been mirrored, so it has no id in this
 * instance and no place in the tree — which is why clicking one is a second call rather than an open.
 */

/**
 * What a hit carries so that clicking it can fetch the message behind it.
 *
 * Nested under `upstream` rather than being the locator outright, for the reason mail's is: `reveal`
 * gets hits from two places, and one shape to test for beats guessing from the absence of fields.
 */
export interface UpstreamLocator {
    upstream: {
        /** Handed back to the service untouched. For chat: a room id and a message id. */
        locator: unknown;
        upstreamId: string;
        /** The room it was said in, for the breadcrumb. Not a container — see {@link toHit}. */
        room: string;
        /**
         * Who said it and when, for the row (ADR 0059).
         *
         * Carried here because there is nowhere else: a `ContainerSearchHit` has a title, a path and a
         * snippet, and this message **has no container in this instance** for the row to read an
         * author out of. Without them an upstream result drew an empty face and no name beside three
         * local ones that had both — the same search, two shapes, for a reason nobody looking at it
         * could see.
         */
        by?: string;
        at?: string;
    };
}

/** Whether a locator names a hit that came from RocketChat's own search rather than the mirror. */
export function isUpstream(locator: unknown): locator is UpstreamLocator {
    return typeof locator === "object" && locator !== null && "upstream" in locator;
}

/** One upstream answer, as a row the shell can draw. */
function toHit(
    hit: { id: string; title: string; snippet: string; by?: string; at?: string; locator?: unknown },
    searched: { id: string; type: string }
): ContainerSearchHit {
    // The room's name travels inside the locator, which is this plugin's to shape: the service put it
    // there so that a result list can say where something was said without a request per row.
    const room = ((hit.locator ?? {}) as { room?: unknown }).room;
    const name = typeof room === "string" ? room : "";
    return {
        // Prefixed, because this list also holds hits from the index and the two id spaces are
        // unrelated: a message id and a container id must not collapse into one row.
        id: `upstream:${hit.id}`,
        /**
         * The container the panel is attached to.
         *
         * There is nothing else honest to put here — this message has no container yet — and it is
         * the right fallback besides: a `reveal` that cannot mirror ends with the shell opening the
         * server or the room, which is where the message is.
         */
        containerId: searched.id,
        type: "rocketchat-message",
        title: hit.title,
        snippet: hit.snippet,
        /**
         * The room it is in **upstream**, drawn as a breadcrumb.
         *
         * The `id` is only ever compared, never opened — the shell trims a hit's ancestry against
         * what is being searched to work out how much of it still needs saying (ADR 0059). Which is
         * why a search **in the room itself** puts the searched container's own id here: it is the
         * same room, and a row that named it would repeat the panel's title on every line while the
         * mirrored rows beside it said nothing. A synthetic id everywhere else, because the room is
         * genuinely not a container here.
         */
        ...(name
            ? {
                  path: [
                      {
                          id: searched.type === "rocketchat-channel" ? searched.id : `upstream:${name}`,
                          title: name,
                          type: "rocketchat-channel"
                      }
                  ]
              }
            : {}),
        locator: {
            upstream: {
                locator: hit.locator,
                upstreamId: hit.id,
                room: name,
                ...(hit.by ? { by: hit.by } : {}),
                ...(hit.at ? { at: hit.at } : {})
            }
        } satisfies UpstreamLocator
    };
}

/**
 * The RocketChat message ids the index has **already** returned for this query.
 *
 * `chat.search` is a question about the *server's* world and it answers about all of it: it has no
 * idea which of the messages it returns Note already holds a copy of. So the recent ones — the ones
 * the mirror has, and the ones a search sorted newest-first puts at the top — came back a second time
 * as things to import, and went on coming back after they *had* been imported, because importing a
 * message changes nothing the next `chat.search` can see. That is the whole of the "it still lists it
 * as remote" report.
 *
 * The comparison has to happen here because only this plugin knows that two of these are the same
 * thing when their `messageId` matches. One batched read for the lot (ADR 0059's `many`), and an
 * empty answer on failure: a dedupe that cannot be done is not a reason to drop the results.
 */
async function alreadyMirrored(ctx: ContainerContext, request: ContainerSearchRequest): Promise<Set<string>> {
    const ids = request.already.filter((hit) => hit.type === "rocketchat-message").map((hit) => hit.containerId);
    if (ids.length === 0) {
        return new Set();
    }
    const containers = await ctx.containers.many([...new Set(ids)]).catch(() => new Map<string, Container>());
    const known = new Set<string>();
    for (const container of containers.values()) {
        const messageId = readMessage(container).messageId;
        if (messageId) {
            known.add(messageId);
        }
    }
    return known;
}

/**
 * Asks the account's own server, and turns what it says into rows.
 *
 * The signal is passed on, which is not a nicety: the panel debounces and aborts, and without it a
 * fast typist opens a search per keystroke against somebody else's chat server — eight rooms at a
 * time.
 */
export async function searchUpstream(
    ctx: ContainerContext,
    request: ContainerSearchRequest
): Promise<{ hits: ContainerSearchHit[]; truncated?: boolean; source?: string }> {
    /**
     * **The scope, not the view's container** (ADR 0059).
     *
     * The panel asks about the open room before it asks about the server, and the door takes a
     * container id already — so this is one `chat.search` in one room, which is both the contextual
     * answer and the deeper one: a room's search returns a whole page where the server's fans out
     * over a dozen rooms and takes ten hits from each (`service/main.ts`).
     *
     * The type is inferred rather than fetched: the only scope this view names besides its own
     * container is a room, and what the type decides is one breadcrumb comparison in {@link toHit}.
     */
    const searched = request.scope || ctx.containerId;
    const searchedType = searched === ctx.containerId ? ctx.container.value.type : "rocketchat-channel";
    const [answer, mirrored] = await Promise.all([
        ctx.containers.searchUpstream(searched, request.query, {
            limit: request.limit,
            signal: request.signal
        }),
        alreadyMirrored(ctx, request)
    ]);
    return {
        hits: answer.hits
            .filter((hit) => {
                const id = ((hit.locator ?? {}) as { messageId?: unknown }).messageId;
                return typeof id !== "string" || !mirrored.has(id);
            })
            .map((hit) => toHit(hit, { id: searched, type: searchedType })),
        truncated: answer.truncated,
        // What the panel heads this half of the list with. The system's name rather than the host:
        // the reader is inside this account already and needs to know these results are somewhere
        // else, not what that somewhere is called in DNS.
        source: "Rocket.Chat"
    };
}

/**
 * Clicking an upstream hit: fetch the message, file it, and show it where it now lives (ADR 0062).
 *
 * Three steps, and the third is the one that is easy to leave out. Mirroring gives a container id,
 * and opening that in a tab would put one line of chat on screen with no room around it and nothing
 * above it — the exact failure `openCapture` exists to prevent (ADR 0028), arrived at from inside
 * the client rather than from the palette. So the room it landed in is read back and handed to the
 * same navigator a local hit uses.
 *
 * `false` when the message has gone upstream since the search — deleted, or a room this account has
 * left. The shell then falls back to opening the container the hit named.
 */
export async function revealUpstream(
    ctx: ContainerContext,
    locator: UpstreamLocator,
    navigator: ChatNavigator
): Promise<boolean> {
    let containerId: string;
    try {
        containerId = await ctx.containers.mirror(
            ctx.containerId,
            locator.upstream.locator,
            locator.upstream.upstreamId
        );
    } catch {
        return false;
    }
    // One `get`, because a message is exactly one level under its room. The alternative is a search
    // hit's `path`, and this message was not in the index when the search ran — it did not exist here.
    const message = await ctx.containers.get(containerId).catch(() => undefined);
    return navigator.reveal(message?.parentId ?? undefined, containerId);
}
