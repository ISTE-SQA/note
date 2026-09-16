import { z } from "zod";
import { idSchema } from "./ids.js";

/**
 * Search (Note.md §3.6, D6). One index over every container type, queried with Postgres full text and
 * filtered by the same ACL guard as everything else — a hit the user may not read is not a hit.
 *
 * The query language is whatever `websearch_to_tsquery` accepts: quoted phrases, `or`, and a leading
 * `-` to exclude. That is a deliberate choice of an existing, forgiving syntax over inventing one.
 */

export const searchQuerySchema = z.object({
    /**
     * The words to match. **May be empty**, and then the filters below are the whole query: "every
     * document changed this week", "everything inside this folder". The alternative was making the UI
     * invent a term for a question that does not have one, and `websearch_to_tsquery('')` matches
     * nothing at all — so an empty `q` switches the ranking from relevance to most recently changed.
     * With no filters either, it is not a question, and the answer is empty.
     */
    q: z.string().max(500).default(""),
    /** Restrict to container types. Repeatable: `?type=document&type=file`. */
    type: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .transform((value) => (value === undefined ? [] : Array.isArray(value) ? value : [value])),
    /** Restrict to a subtree — the container itself and everything beneath it. */
    container: idSchema.optional(),
    /**
     * Inclusive bounds on when it last changed — **where it is really from** (ADR 0184).
     *
     * `shownUpdatedAt`: the source's date for anything mirrored from another system, this instance's
     * for everything else. A search for what changed last week therefore finds the mail that arrived
     * last week and not the nine years of chat that were imported then, which is the question people
     * were actually asking and the one this could not answer until the sources' dates were kept.
     */
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    /**
     * Inclusive bounds on when it was **made**, on the same rule (`shownCreatedAt`).
     *
     * A second pair rather than a mode on the first, because the two are different questions and a
     * reader asks them together: everything written in March, edited since April.
     */
    createdFrom: z.iso.datetime().optional(),
    createdTo: z.iso.datetime().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    /** Offset paging. The result set is ranked, so a keyset cursor would have nothing stable to key on. */
    offset: z.coerce.number().int().min(0).max(1000).default(0)
});

export type SearchQuery = z.input<typeof searchQuerySchema>;

export const searchHitSchema = z.object({
    containerId: idSchema,
    type: z.string(),
    title: z.string(),
    /** The container's own icon, or null to fall back to the container type's. */
    icon: z.string().nullable(),
    /**
     * Where it sits, root first, so the UI can show a path without a query per hit.
     *
     * The `type` is carried for search **capture** (ADR 0060): resolving which ancestor a hit should
     * open is a walk over this list, and it has to be answerable without a request per ancestor —
     * which is the same reason the path is here at all.
     */
    path: z.array(z.object({ id: idSchema, title: z.string(), type: z.string() })),
    /** `ts_headline` output: the matching words wrapped in `<mark>`, everything else escaped. */
    snippet: z.string(),
    rank: z.number(),
    /**
     * When it last changed and when it was made, **as the reader is shown them** — the source's
     * dates where the hit is mirrored from another system, this instance's otherwise (ADR 0184).
     *
     * The row's own `updated_at` is not here and has no reason to be: it says when this instance
     * last wrote the row, which is a fact about our storage and not about the thing that was found.
     */
    updatedAt: z.iso.datetime(),
    createdAt: z.iso.datetime()
});

export type SearchHit = z.infer<typeof searchHitSchema>;

export const searchResponseSchema = z.object({
    hits: z.array(searchHitSchema),
    /**
     * Whether another page exists. Deliberately not a total: counting matches means resolving the ACL
     * for every row in the index, and a number nobody reads is not worth that.
     */
    hasMore: z.boolean()
});

export type SearchResponse = z.infer<typeof searchResponseSchema>;

/**
 * Searching **upstream**, past what has been mirrored (ADR 0062, phase 5 of the search proposal).
 *
 * The index above answers "what is in this instance". For a mirror — a mail account, a chat server, a
 * wiki — that is a strict subset of what the person means by "search my mail": the mirror keeps the
 * most recent `n` per folder on purpose (§7.7's "never a sync-all path"), and the mail from March is
 * upstream and findable there and nowhere here.
 *
 * So there is a second door, and it is deliberately a *different* one rather than more of the first.
 * The index is instant, ranked, ACL-checked and offline-capable; this is a network call to somebody
 * else's server, with their idea of relevance and their rate limits. Pretending they are one thing
 * would mean the whole result list waiting for the slowest participant, which is why
 * `ContainerTypeImpl.search` is an `AsyncIterable`: local hits arrive first and upstream ones land
 * beside them when they land.
 */

/**
 * One thing somebody else's server says it has.
 *
 * **Not a container.** A hit here may never have been mirrored, so it has no id in this instance, no
 * ACL row and no place in the tree — which is why it carries only what a result row needs to draw
 * itself, plus whatever the owning plugin needs to fetch it later.
 */
export const upstreamHitSchema = z.object({
    /**
     * Distinct within one answer, and stable while the query is. The upstream's own identifier where
     * there is one — an IMAP UID, a RocketChat message id, a page title — because that is what makes
     * "I have already mirrored this one" answerable without a second round trip.
     */
    id: z.string().min(1).max(500),
    title: z.string().max(1000),
    /**
     * The matching words in context. Same contract as the index's: `<mark>` is the only markup that
     * may appear and **everything else must be escaped by whoever wrote it**, because the shell
     * renders a snippet as markup in order to show the highlight.
     */
    snippet: z.string().max(4000).default(""),
    /** Who wrote or sent it, where the upstream says. A sender, a speaker, an author. */
    by: z.string().max(400).optional(),
    /**
     * The **identity** behind that name, where the upstream has one: a mail address, a handle.
     *
     * Never shown. It is what makes a person the same person on both sides of the mirror, and the two
     * things that need it are both about *recognition*. A drawn avatar is a pure function of the
     * identity (`mail/src/lib/avatar.ts`), so without this a mail found on the server and the same
     * mail once it is mirrored are two different colours with two different sets of initials, side by
     * side in one list — which is what a reader reports as "wtf, these are the same person". And two
     * people can share a display name, where an address never lies about which of them wrote this.
     *
     * Optional because not every upstream has one to give, and a row that has only a name is still a
     * row worth drawing.
     */
    byId: z.string().max(400).optional(),
    /** When, where the upstream says. */
    at: z.iso.datetime().optional(),
    /**
     * The container this already is, when the mirror has it.
     *
     * Filled in by the plugin's service, which is the only thing that can match an upstream id to a
     * container it wrote. Present means the hit opens like any other; absent means it has to be
     * mirrored first, which is what {@link containerMirrorRequestSchema} is for.
     */
    containerId: idSchema.optional(),
    /**
     * Where it lives upstream — **opaque to the platform**, handed straight back on a mirror request.
     *
     * A mailbox and a UID, a room and a message id, a page title and a revision: the plugin that
     * produced it is the only thing that has to understand it, exactly as `locator` works for a hit
     * inside a container (ADR 0059).
     */
    locator: z.unknown().optional()
});

export type UpstreamHit = z.infer<typeof upstreamHitSchema>;

export const containerSearchQuerySchema = z.object({
    q: z.string().min(1).max(500),
    /**
     * A ceiling, not a quota. Upstream servers page differently and some of them badly, so this is
     * what the platform will *accept*, and a service that can bound its own request bounds it to this.
     */
    limit: z.coerce.number().int().min(1).max(50).default(20)
});

export type ContainerSearchQuery = z.input<typeof containerSearchQuerySchema>;

export const containerSearchResponseSchema = z.object({
    hits: z.array(upstreamHitSchema),
    /**
     * Whether the upstream had more than it was asked for.
     *
     * Said out loud because the alternative reading is wrong in a way that matters: a mirror that
     * answers with ten hits and no flag is saying "there are ten", and one that answers with ten and
     * this flag is saying "there are at least ten and I stopped".
     */
    truncated: z.boolean().default(false)
});

export type ContainerSearchResponse = z.infer<typeof containerSearchResponseSchema>;

/**
 * Mirror-on-demand: make one upstream thing a real container so it can be opened.
 *
 * The separation from the search is the point. Searching must not write to the tree — a person typing
 * into a box would otherwise be filing mail as a side effect of thinking — so a hit stays a
 * description until it is clicked, and clicking is what asks for this.
 */
export const containerMirrorRequestSchema = z.object({
    /** The `locator` from the hit, unchanged. The plugin's service is what reads it. */
    locator: z.unknown(),
    /** The `id` from the hit, so a service can answer without parsing its own locator twice. */
    upstreamId: z.string().min(1).max(500).optional()
});

export type ContainerMirrorRequest = z.infer<typeof containerMirrorRequestSchema>;

export const containerMirrorResponseSchema = z.object({
    /** What to open. A container that already existed, or one that has just been written. */
    containerId: idSchema
});

export type ContainerMirrorResponse = z.infer<typeof containerMirrorResponseSchema>;
