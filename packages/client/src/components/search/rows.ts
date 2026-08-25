import { containerTypeFor, pluginContextFor } from "@/state/plugins";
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
