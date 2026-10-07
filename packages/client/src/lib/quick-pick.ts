/**
 * How the container quick pick orders what it found (§3.6).
 *
 * The picker asks two questions at once — "the one called X", which is search, and "which of these",
 * which is browsing — and the answer has to be a single list, because there is only one field and one
 * pair of arrow keys. What makes that list readable is a scoring rule that is stated rather than
 * emergent: **how well the words match, plus where the thing is**, and nothing else.
 *
 * Where it is beats a slightly better spelling. Somebody who has walked into a folder is talking about
 * that folder, so a child of it starts 60 points up — enough that a substring match here outranks a
 * prefix match on the other side of the tree. The one thing that bonus cannot outrank is an *exact*
 * title match, which scores far enough above everything to be unreachable. That is the whole of
 * "matches in the current directory are preferred".
 *
 * Kept out of the component because it is the part with rules, and rules deserve a test that does not
 * need a browser.
 */

/** Where a candidate sits relative to the folder the picker is standing in. */
export type Origin = "here" | "below" | "elsewhere";

const originBonus: Record<Origin, number> = {
    /** A direct child of the folder being looked at. */
    here: 60,
    /** Somewhere under it, but not directly in it. */
    below: 25,
    elsewhere: 0
};

/**
 * A title match: how good, and which characters. The ranges are what the row underlines, so a person
 * can see *why* a row is in the list — the difference between a list that looks sorted and one that
 * looks arbitrary.
 */
export interface TitleMatch {
    score: number;
    /** `[start, end)` offsets into the title, in order, non-overlapping. */
    ranges: [number, number][];
}

/**
 * The five ways a query can match a title, in the order anybody would rank them if asked.
 *
 * The last one is a subsequence — the letters in order with anything in between — which is what makes
 * `dsn` find "Design notes". It is scored well below a substring and pays for every gap, because a
 * subsequence match on a long title is usually a coincidence: three letters match almost everything.
 */
export function matchTitle(query: string, title: string): TitleMatch | undefined {
    const needle = query.trim().toLowerCase();
    if (needle === "") {
        return { score: 0, ranges: [] };
    }
    const haystack = title.toLowerCase();

    // Far above the rest, and deliberately out of reach of the place bonus: somebody who has typed a
    // container's whole name has named it, and a longer title in the folder they happen to be standing
    // in is not what they meant.
    if (haystack === needle) {
        return { score: 200, ranges: [[0, needle.length]] };
    }
    if (haystack.startsWith(needle)) {
        return { score: 100, ranges: [[0, needle.length]] };
    }

    const at = haystack.indexOf(needle);
    if (at > 0) {
        // A match that starts a word reads as the name of the thing — "notes" in "Design notes" — and
        // one that starts mid-word reads as a coincidence: "ign" in "Design".
        const boundary = /[\s\-_/.:]/.test(haystack[at - 1]);
        return { score: boundary ? 85 : 70, ranges: [[at, at + needle.length]] };
    }

    return subsequence(needle, haystack);
}

function subsequence(needle: string, haystack: string): TitleMatch | undefined {
    const ranges: [number, number][] = [];
    let gaps = 0;
    let at = 0;
    for (const character of needle) {
        const found = haystack.indexOf(character, at);
        if (found < 0) {
            return undefined;
        }
        if (found > at) {
            gaps += 1;
        }
        // Runs are merged so that "des" in "Design" underlines one word rather than three letters.
        const last = ranges.at(-1);
        if (last && last[1] === found) {
            last[1] = found + 1;
        } else {
            ranges.push([found, found + 1]);
        }
        at = found + 1;
    }
    return { score: Math.max(20, 45 - gaps * 3), ranges };
}

/** What the picker knows about one row before it has been scored. */
export interface QuickPickCandidate {
    id: string;
    title: string;
    origin: Origin;
    /** The index's own relevance, for a hit that matched on its body rather than its title. */
    rank?: number;
    /** ISO instant, the tiebreak when nothing else separates two rows. */
    updatedAt?: string;
    /** A body match from the index: it is a real answer even when the title says nothing. */
    matchedBody?: boolean;
}

export interface ScoredCandidate<T extends QuickPickCandidate> {
    candidate: T;
    score: number;
    /** Empty for a body match, and for every row when the query is empty. */
    ranges: [number, number][];
}

/**
 * Scores and orders candidates, dropping the ones the query rules out.
 *
 * A body match with no title match survives with a low base — the index found the words *somewhere*,
 * which is exactly the thing browsing cannot do — and so lands under every title match and above
 * nothing. An empty query drops the matching question entirely and orders by place, then **as given**:
 * the candidates arrive in the tree's own order, and a list that reshuffled a folder by what changed
 * last made the same folder read differently in the picker and in the sidebar beside it.
 */
export function scoreCandidates<T extends QuickPickCandidate>(candidates: T[], query: string): ScoredCandidate<T>[] {
    const needle = query.trim();
    const scored: ScoredCandidate<T>[] = [];
    for (const candidate of candidates) {
        const match = matchTitle(needle, candidate.title);
        if (!match && !candidate.matchedBody) {
            continue;
        }
        scored.push({
            candidate,
            score: (match?.score ?? 10) + originBonus[candidate.origin],
            ranges: match?.ranges ?? []
        });
    }
    // `sort` is stable, so equal scores keep the order they came in.
    return needle === "" ? scored.sort((left, right) => right.score - left.score) : scored.sort(compare);
}

function compare<T extends QuickPickCandidate>(left: ScoredCandidate<T>, right: ScoredCandidate<T>): number {
    if (left.score !== right.score) {
        return right.score - left.score;
    }
    const rank = (right.candidate.rank ?? 0) - (left.candidate.rank ?? 0);
    if (rank !== 0) {
        return rank;
    }
    const recency = (right.candidate.updatedAt ?? "").localeCompare(left.candidate.updatedAt ?? "");
    return recency !== 0 ? recency : left.candidate.title.localeCompare(right.candidate.title);
}

/**
 * Splits a typed path off the front of the query: `projects/notes/spec` is "walk into projects, then
 * notes, and search for spec". Only the last segment is a search; everything before it is navigation,
 * which is the whole of the text-based directory navigation this field offers.
 */
export function splitPath(value: string): { segments: string[]; query: string } {
    const parts = value.split("/");
    const query = parts.pop() ?? "";
    return { segments: parts.map((part) => part.trim()).filter((part) => part !== ""), query };
}
