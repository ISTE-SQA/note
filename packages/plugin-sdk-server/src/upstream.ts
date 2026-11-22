import type { PluginRpcEnvelope, UpstreamHit } from "@note/protocol";

/**
 * The two actions a **mirror** answers so that searching it means searching the whole thing
 * (ADR 0062).
 *
 * A mirror is bounded on purpose — `Note.md` §7.7 says there is never a sync-all path — so the
 * platform's index holds the recent slice and somebody else's server holds the rest. These are how
 * the rest is reached:
 *
 * ```
 * container.search   read    ask the upstream; write nothing
 * container.mirror   write   make exactly one upstream thing a container
 * ```
 *
 * Two rather than one, because folding them together would mean *typing into a search box* files mail
 * into the tree. The platform checks the caller's permission before either arrives — `view` for the
 * first, `edit` for the second — so a handler is answering a question that has already been allowed.
 *
 * Nothing here is a base class or a framework. A mirror's service already exists and already has
 * handlers; these are the names, the payload shapes and the parsing, so that four services do not
 * each invent them.
 */

export const searchAction = "container.search";
export const mirrorAction = "container.mirror";

/** What the platform sends with `container.search`. */
export interface UpstreamSearchInput {
    /** The container being searched — an account, a server, a wiki. Its type is on the envelope. */
    containerId: string;
    containerType: string;
    /** Whose search this is. A mirror reads at the *user's* authority, never its own. */
    userId: string;
    /** What was typed. Passed through untouched: the upstream's query language is the upstream's. */
    q: string;
    /** The most the platform will carry back. Bound your own request to it rather than paging past it. */
    limit: number;
}

/** What the platform sends with `container.mirror`. */
export interface UpstreamMirrorInput {
    containerId: string;
    containerType: string;
    userId: string;
    /** The `locator` from the hit, exactly as this service produced it. */
    locator: unknown;
    /** The hit's `id`, when it had one — usually enough on its own to find the thing again. */
    upstreamId?: string;
}

/**
 * Reads a `container.search` envelope, with the bounds already applied.
 *
 * `limit` is clamped rather than trusted: it arrives from the platform, which has already clamped it,
 * and a service that is the last line before somebody else's mail server should not be the one place
 * that assumes an upstream number is sane.
 */
export function readSearchInput(envelope: PluginRpcEnvelope, maxLimit = 50): UpstreamSearchInput {
    const payload = (envelope.payload ?? {}) as { q?: unknown; limit?: unknown };
    const limit = typeof payload.limit === "number" && Number.isFinite(payload.limit) ? payload.limit : 20;
    return {
        containerId: envelope.containerId,
        containerType: envelope.containerType,
        userId: envelope.userId,
        q: typeof payload.q === "string" ? payload.q : "",
        limit: Math.max(1, Math.min(Math.floor(limit), maxLimit))
    };
}

/** An upstream-mirror request's envelope and payload, read into what the mirror handler needs. */
export function readMirrorInput(envelope: PluginRpcEnvelope): UpstreamMirrorInput {
    const payload = (envelope.payload ?? {}) as { locator?: unknown; upstreamId?: unknown };
    return {
        containerId: envelope.containerId,
        containerType: envelope.containerType,
        userId: envelope.userId,
        locator: payload.locator,
        ...(typeof payload.upstreamId === "string" && { upstreamId: payload.upstreamId })
    };
}

/**
 * The three characters that could start a tag, replaced before a snippet is built.
 *
 * **A mirror's snippet is somebody else's text**, which is the whole reason this is here and not
 * optional. `<mark>` is the only markup a snippet may contain (the shell renders it as markup in
 * order to show the highlight), so a mail whose body contains `<script>` must arrive as the *word*.
 * Ampersand first, or the escapes escape each other.
 *
 * The same rule the platform's own `ts_headline` path applies in SQL — see `@note/search-sql`.
 */
export function escapeSnippet(text: string): string {
    return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * A snippet around the first match, with the matched words marked.
 *
 * Deliberately simple: a case-insensitive find of the whole query, then of its first word, and
 * failing both the opening of the text. An upstream that returns its own highlighted extract should
 * use that instead — this is for the ones that hand back a body and nothing else, which is most of
 * them.
 */
export function snippetAround(text: string, query: string, radius = 90): string {
    const flat = text.replace(/\s+/g, " ").trim();
    if (!flat) {
        return "";
    }
    const needle = query.trim();
    const words = needle.split(/\s+/).filter(Boolean);
    let at = needle ? flat.toLowerCase().indexOf(needle.toLowerCase()) : -1;
    let length = needle.length;
    if (at < 0 && words[0]) {
        at = flat.toLowerCase().indexOf(words[0].toLowerCase());
        length = words[0].length;
    }
    if (at < 0) {
        const head = flat.slice(0, radius * 2);
        return escapeSnippet(head) + (flat.length > head.length ? "…" : "");
    }
    const from = Math.max(0, at - radius);
    const to = Math.min(flat.length, at + length + radius);
    return (
        (from > 0 ? "…" : "") +
        escapeSnippet(flat.slice(from, at)) +
        `<mark>${escapeSnippet(flat.slice(at, at + length))}</mark>` +
        escapeSnippet(flat.slice(at + length, to)) +
        (to < flat.length ? "…" : "")
    );
}

/** What a `container.search` handler answers with. */
export interface UpstreamSearchAnswer {
    hits: UpstreamHit[];
    /** True when the upstream had more than it was asked for. See the field's note in the protocol. */
    truncated?: boolean;
}
