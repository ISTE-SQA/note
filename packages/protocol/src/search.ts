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
    /** Inclusive bounds on the container's last change. */
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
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
    updatedAt: z.iso.datetime()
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
