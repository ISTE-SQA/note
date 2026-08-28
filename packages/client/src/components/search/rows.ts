import { containerTypeFor, pluginContextFor } from "@/state/plugins";
import { capturesOpen } from "@/state/container-types";
import type { HitRowContext } from "@note/plugin-api";

/**
 * Which component draws a search result — the type's own row, or the shell's.
 *
 * Asked in three places now: a container's search panel, the palette, and the start page. It used to
 * be asked only in the panel, and the result was that the same chat message looked like a chat message
 * in one list and like a document in the other two — the shell's row prints a title and a snippet, and
 * a chat message's "title" *is* its first line, so it was printed twice with the speaker left out.
 *
 * The reason it was only the panel is that a plugin row is handed a `ctx`, and the panel had one to
 * hand: the mounted instance of the container being searched. The palette searches everything and is
 * standing in nothing. So a row gets whichever context there is — see {@link HitRowContext} — and the
 * plugin's own is enough for what a row does.
 */
export function rowContextFor(hit: { type: string }, inContainer?: HitRowContext): HitRowContext | undefined {
    const type = containerTypeFor(hit.type);
    if (!type?.impl.renderHit) {
        return undefined;
    }
    return inContainer ?? pluginContextFor(type.pluginId);
}

/**
 * The page a hit is a **block of**, when it is one (ADR 0084).
 *
 * A table made on a page, and a page's own sections and fences, are containers so that two people can
 * edit one grid and so that a heading can be pointed at — not because anybody files them beside their
 * page. As results they are a second entry for the same place, named "Table", under a document that
 * may not be in the list at all if its own text did not match; and clicking one opens the page
 * regardless, because the page captures it. So the row is drawn as the page and the list keeps one
 * row per page ({@link collapseBlocks}).
 *
 * Three conditions, and each is the difference between this and a wrong guess:
 *
 * - **The type says it is part of a page** (`ContainerTypeImpl.partOfPage`). A drawing embedded in a
 *   document is not — it is a thing of its own that happens to be shown there — and a type whose
 *   plugin has not loaded yet says nothing, which leaves the row as it was.
 * - **Its parent is what a click would open.** A table filed in a folder is part of nothing, and
 *   naming the folder would be a lie about both of them.
 * - **The parent is not what is being searched.** In a page's own panel the page is the subject of
 *   every row, and a block's own name is the only thing telling one row from another.
 */
export function pageOfHit(
    hit: { type: string; path?: readonly { id: string; title: string; type: string }[] },
    scope?: string
): { id: string; title: string; type: string } | undefined {
    if (containerTypeFor(hit.type)?.impl.partOfPage !== true) {
        return undefined;
    }
    const parent = hit.path?.[hit.path.length - 1];
    return parent && parent.id !== scope && capturesOpen(parent.type) ? parent : undefined;
}

/**
 * One row per place: a block of a page stands for its page, and a page is listed once.
 *
 * The first hit wins, which is the ranking's answer and not this function's — a table's cell may well
 * be the better match for what was typed, and its snippet is then the one worth quoting. What is
 * dropped is only ever a second row for somewhere already in the list.
 */
export function collapseBlocks<
    T extends { containerId: string; type: string; path?: readonly { id: string; title: string; type: string }[] }
>(hits: readonly T[], scope?: string): T[] {
    const seen = new Set<string>();
    return hits.filter((hit) => {
        const place = pageOfHit(hit, scope)?.id ?? hit.containerId;
        if (seen.has(place)) {
            return false;
        }
        seen.add(place);
        return true;
    });
}
