/**
 * The key a response is kept under, which is **not** simply the URL it arrived on.
 *
 * The copy is a map from request to answer, and `backfill.ts` says the hazard out loud: it is keyed
 * by path *and query*, so a copy fetched under any other URL is a row nothing will read. For almost
 * every route that is exactly right — a different query is a different question. A children listing
 * is the one place it is wrong, and it is wrong in a way that produces a 503 rather than a miss
 * anybody would notice.
 *
 * `GET /api/containers/:id/children` is asked with a `limit` by nearly everyone who asks it, and the
 * number is the **caller's** preference rather than anything about the answer: the sidebar and the
 * directory plugin page with 200, `editor-document`'s block source and three plugin views ask for
 * 500, and the walk that fills the copy stores 200. So the same level, already on this machine, is a
 * miss for two callers out of three — and offline a miss is "this machine cannot reach the server,
 * and does not have a copy of this", under a container the person is looking straight at.
 *
 * Dropping `limit` from the key is safe because of how every one of those callers is written: each
 * pages until `nextCursor` is null, so a stored page that is larger than the one asked for is read
 * correctly, and one that is smaller is followed by the cursor that was stored with it. What must
 * **not** be dropped is `after`, which is not a preference — it names which page this is.
 *
 * `sort` and `dir` stay in the key, and they are the counter-example that makes the rule legible:
 * they are not a preference about *how much* of an answer to hand back, they change what the answer
 * **is**, so a listing kept in tree order cannot stand in for one asked for newest-first. The client
 * leaves both off entirely for the default order (`api.ts`, `directory/lib/children.ts`), which is
 * why every level the walk has ever stored is still a hit for the listing somebody normally opens.
 * A reordered listing offline is a miss, and shows the same "could not be loaded" a search does —
 * both are questions this copy was never asked.
 *
 * Applied on the way in and on the way out, so the walk, the offline writer and the reader all agree.
 * Anything that is not a children listing is left exactly as it came.
 */

const childrenListing = /^\/api\/containers\/[^/]+\/children$/;

export function cacheKey(pathWithSearch: string): string {
    const split = pathWithSearch.indexOf("?");
    if (split === -1) {
        return pathWithSearch;
    }
    const pathname = pathWithSearch.slice(0, split);
    if (!childrenListing.test(pathname)) {
        return pathWithSearch;
    }
    const params = new URLSearchParams(pathWithSearch.slice(split + 1));
    params.delete("limit");
    // Sorted, so that `?after=x&limit=1` and `?limit=1&after=x` are one row rather than two.
    params.sort();
    const rest = params.toString();
    return rest.length > 0 ? `${pathname}?${rest}` : pathname;
}
