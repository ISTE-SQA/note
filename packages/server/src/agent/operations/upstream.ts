import { escalate, type Risk } from "@note/protocol";
import { sql } from "drizzle-orm";
import { containers } from "../../db/schema.js";
import { asNumber, asRecord, requireId } from "./helpers.js";
import type { Operation, OperationContext, OperationDeps } from "./registry.js";

/**
 * Asking a mirror what it has **not** fetched, on the assistant's behalf (ADR 0062, ADR 0035).
 *
 * The index the assistant searches is what this instance holds, and for a mail account or a chat
 * server that is a window on purpose: the mail from March is on somebody else's server and
 * invisible to `search_containers`. These two are the same doors the panel uses — the search, and
 * then the one write that turns a result into something readable.
 *
 * ### Why these are `write` and not `read`
 *
 * They change nothing that belongs to this deployment, and the first one changes nothing anywhere —
 * by the letter of ADR 0035's table that is `read`. It is not, and the reason is the rule the ADR
 * states above the table: **the assistant may pull from a system you have already connected, and a
 * bounded pull is 🔵**. A read that reaches a wiki, a mail server or somebody's chat is a request
 * that leaves the building — it spends an API budget that is not ours, it appears in somebody else's
 * logs, and it can get an account rate-limited. A person who agreed the assistant may read their
 * tree did not thereby agree it may interrogate their employer's chat server.
 *
 * So both spend one of the turn's pulls, and the ninth asks like every other call that leaves this
 * process — which is what stops "search the server" in a loop from being "fetch everything" spelled
 * slowly. {@link budgeted} is where that is applied; the same three lines live in `plugins.ts` for
 * the same reason, and they are three lines rather than a shared helper because the *note* each one
 * writes into the approval is different.
 *
 * ### What is deliberately not here
 *
 * There is no push. Nothing in this file sends, posts, replies or marks anything read upstream; the
 * mirrors' own services keep those behind `never` and the absence here is the same rule stated once
 * more (ADR 0035).
 */
/** ADR 0035's ninth call: once the turn's pulls are gone, anything that would spend another asks. */
function budgeted(ctx: OperationContext): Risk {
    return ctx.pulls.exhausted ? escalate("write", "confirm") : "write";
}

/** Why the approval says what it says, when the budget is what raised it. */
function budgetNote(ctx: OperationContext): string {
    return ctx.pulls.exhausted
        ? ` — the ${ctx.pulls.spent + 1}th call out of this deployment in this turn, past the ${ctx.pulls.limit} it is allowed without asking`
        : "";
}

/** The two pull-from-upstream operations, both budgeted by {@link budgeted}. */
export function upstreamOperations(deps: OperationDeps): Operation[] {
    return [searchUpstreamOperation(deps), mirrorUpstreamOperation(deps)];
}

/** The machine-readable half of a `search_upstream` answer: the hits, each with its opaque locator. */
const searchUpstreamResult: Record<string, unknown> = {
    type: "object",
    properties: {
        hits: {
            type: "array",
            items: {
                type: "object",
                properties: {
                    title: { type: "string" },
                    snippet: { type: "string" },
                    by: { type: "string" },
                    at: { type: "string" },
                    locator: { type: "object", additionalProperties: true }
                }
            }
        },
        truncated: { type: "boolean" }
    }
};

/** What `search_upstream` tells the model it does: search the far side, and what the results are not. */
const searchUpstreamDescription =
    "Search the external system a mirror stands for — a mail account's IMAP server, a chat " +
    "server, a wiki — for things this instance has never copied. Use it when " +
    "search_containers finds nothing and the container is a mirror of somewhere else, or " +
    "when the user asks about something older than what is here. The results are not " +
    "containers and cannot be read: call mirror_upstream on the one that matters to make it " +
    "one. Fails on a container that has no upstream, which is most of them.";

/** The arguments of `search_upstream`: which mirror, what to look for, how many. */
const searchUpstreamArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: {
            type: "string",
            description:
                "The mirror to ask: a mail account or folder, a chat server or room, a wiki " +
                "page or site. What is searched is that system, narrowed where the container " +
                "is a part of one."
        },
        q: { type: "string", description: "What to look for. The upstream's own search syntax works." },
        limit: { type: "integer", minimum: 1, maximum: 20 }
    },
    required: ["containerId", "q"]
};

/** One `search_upstream` hit as the model reads it: numbered, with who, when, the snippet and its locator. */
function upstreamHitLine(
    hit: { title: string; snippet: string; by?: string; at?: string; locator: unknown },
    index: number
): string {
    const who = hit.by ? ` — ${hit.by}` : "";
    const when = hit.at ? ` (${hit.at})` : "";
    return `${index + 1}. ${hit.title}${who}${when}\n   ${hit.snippet}\n   locator: ${JSON.stringify(hit.locator)}`;
}

/** `search_upstream`: the external system behind a mirror, searched for what this instance never copied. One pull. */
function searchUpstreamOperation(deps: OperationDeps): Operation {
    return {
        name: "search_upstream",
        label: "Search the system behind a mirror",
        reachesOut: true,
        // The query is free text the model wrote, sent to somebody else's server: asked about in a
        // chat, in every mode (security review 2026-12-14 M14, `runtime/reach.ts`).
        sendsText: true,
        risk: "write",
        description: searchUpstreamDescription,
        args: searchUpstreamArgs,
        classify: (ctx) => budgeted(ctx),
        describe: async (ctx, args) =>
            `Search the system behind “${await titleOf(deps, ctx.userId, args.containerId)}” for “${String(args.q ?? "")}”${budgetNote(ctx)}`,
        result: searchUpstreamResult,
        async run(ctx, args) {
            ctx.pulls.spend();
            const answer = await deps.upstream.search(ctx.userId, requireId(args.containerId), {
                q: String(args.q ?? ""),
                limit: asNumber(args.limit, 8)
            });
            const value = {
                hits: answer.hits.map((hit) => ({
                    title: hit.title,
                    // The marks are the panel's, and a model reads prose: `<mark>` in a snippet is
                    // markup the assistant would have to be told to ignore.
                    snippet: hit.snippet.replace(/<\/?mark>/g, ""),
                    ...(hit.by ? { by: hit.by } : {}),
                    ...(hit.at ? { at: hit.at } : {}),
                    // Opaque, and passed back untouched to mirror one. What it means is the
                    // plugin's business and is never read here (ADR 0062).
                    locator: hit.locator ?? {}
                })),
                truncated: answer.truncated
            };
            if (value.hits.length === 0) {
                return {
                    summary: "nothing on the server",
                    detail: "The system behind that mirror has nothing matching either.",
                    value
                };
            }
            return {
                summary: `${value.hits.length} on the server`,
                detail:
                    value.hits.map(upstreamHitLine).join("\n") +
                    (value.truncated ? "\n[…more on the server; narrow the search]" : "") +
                    "\nNone of these is a container yet. mirror_upstream with a locator makes one.",
                value
            };
        }
    };
}

/** What `mirror_upstream` tells the model it does: one hit, filed here, sending nothing. */
const mirrorUpstreamDescription =
    "Fetch one result of search_upstream and file it in the tree, so it can be read, quoted " +
    "and linked like anything else. Takes the locator from that result untouched. Answers " +
    "with the container's id — which may be one that already existed, because a thing that " +
    "is already here is not copied twice. Nothing is sent anywhere: this reads from the " +
    "external system and writes here.";

/** The arguments of `mirror_upstream`: the mirror searched, and the hit's locator as it came back. */
const mirrorUpstreamArgs: Record<string, unknown> = {
    type: "object",
    properties: {
        containerId: {
            type: "string",
            description: "The same mirror the search was run against."
        },
        locator: {
            type: "object",
            description: "The `locator` from the hit, exactly as it came back.",
            additionalProperties: true
        }
    },
    required: ["containerId", "locator"]
};

/** `mirror_upstream`: one `search_upstream` hit filed in the tree as a container of the agent's own. One pull. */
function mirrorUpstreamOperation(deps: OperationDeps): Operation {
    return {
        name: "mirror_upstream",
        label: "Copy one thing from the system behind a mirror",
        reachesOut: true,
        risk: "write",
        description: mirrorUpstreamDescription,
        args: mirrorUpstreamArgs,
        classify: (ctx) => budgeted(ctx),
        describe: async (ctx, args) =>
            `Copy one result from the system behind “${await titleOf(deps, ctx.userId, args.containerId)}” into the tree${budgetNote(ctx)}`,
        result: {
            type: "object",
            properties: { containerId: { type: "string" } }
        },
        async run(ctx, args) {
            ctx.pulls.spend();
            const since = await clockOf(deps);
            const mirrored = await deps.upstream.mirror(ctx.userId, requireId(args.containerId), {
                locator: asRecord(args.locator)
            });
            /**
             * Counted as the assistant's own when this call made it, so tidying up after itself stays
             * `write`.
             *
             * Arguable and decided this way on purpose: the *content* is somebody else's mail, but
             * the container is one this turn caused to exist, and a turn that files three results
             * and is asked to undo that should not need three confirmations. **Only** when this turn
             * caused it: the answer may name a container that was already here — mirrored by the
             * sync, filed by the person, by another conversation — and that one nobody agreed the
             * assistant may rearrange (security review 2026-12-14 L21).
             */
            if (await createdSince(deps, mirrored.containerId, since)) {
                ctx.own.add(mirrored.containerId);
            }
            return {
                summary: "copied here",
                detail: `It is now a container: ${mirrored.containerId}. read_container reads it.`,
                value: { containerId: mirrored.containerId }
            };
        }
    };
}

/**
 * The database's clock, now. Read from the database rather than from this process because a
 * container's `created_at` is the database's, and two clocks are a race {@link createdSince} loses.
 */
async function clockOf(deps: OperationDeps): Promise<string> {
    const rows = await deps.db.execute<{ now: string }>(sql`select clock_timestamp()::text as now`);
    return rows[0]!.now;
}

/** Whether a container was made at or after `since` (a {@link clockOf} reading): made by the call in between. */
async function createdSince(deps: OperationDeps, containerId: string, since: string): Promise<boolean> {
    const rows = await deps.db.execute<{ fresh: boolean }>(
        sql`select created_at >= ${since}::timestamptz as fresh from ${containers} where id = ${containerId}::uuid`
    );
    return rows[0]?.fresh === true;
}

/** The mirror's own title, for an approval that names what it is about to reach out to. */
async function titleOf(deps: OperationDeps, userId: string, containerId: unknown): Promise<string> {
    const id = typeof containerId === "string" ? containerId : "";
    // Read as the person, so a container they may not see is unnamed rather than named to them.
    // cosmetic: a generic name in the approval sentence; `run` meets and reports the real failure
    const container = await deps.containers.get(userId, id).catch(() => undefined);
    return container?.title ?? "that container";
}
