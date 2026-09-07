/**
 * The key a response is kept under.
 *
 * The copy is a map from request to answer, keyed by path *and query*, so a copy fetched under any
 * other URL is a row nothing will read. For every route that still reaches this, that is exactly
 * right — a different query is a different question, and the bytes of a blob are the same bytes
 * however many times they are asked for.
 *
 * ### What used to be here, and why it is not
 *
 * A children listing was the exception, and it was carved out here: `limit` was stripped from the
 * key, because `GET /api/containers/:id/children` is asked with one by nearly everyone who asks it
 * and the number is the **caller's** preference rather than anything about the answer. The sidebar
 * and the directory plugin page by 200, `editor-document`'s block source and three plugin views ask
 * for 500, and the walk stored 200 — so the same level, already on this machine, was a miss for two
 * callers out of three, and offline a miss is "this machine cannot reach the server, and does not
 * have a copy of this" under a container the person is looking straight at.
 *
 * It worked, and it was a workaround for the shape of the store rather than a fact about the data.
 * It also only ever covered `limit`: a listing asked for in a different **order**, or with a title
 * filter, stayed a miss, because those genuinely change the answer and no key rewriting can help.
 *
 * Container reads do not come through here any more. `store/model.ts` answers them from rows, where
 * paging, ordering and filtering are `where` clauses over a level the copy holds rather than
 * properties of the string it was fetched with — which covers the `limit` case this carve-out was
 * for, and the two it could not reach. See `store/offline.ts`, where those routes are `model`.
 *
 * So this is the identity again, and the comment is longer than the code on purpose: the next person
 * to notice that two URLs mean the same thing should reach for the model rather than for this.
 */
export function cacheKey(pathWithSearch: string): string {
    return pathWithSearch;
}
