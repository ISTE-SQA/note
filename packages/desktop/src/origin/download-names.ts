import { URL } from "node:url";
import { blobContentDisposition, match } from "@note/protocol";
import type { OriginContext } from "./context.js";

/**
 * The name a saved file gets when the copy answers for it, and the plain URL a `&download=1` read is
 * the same bytes as.
 *
 * A module of its own because the copy keeps bytes and types and never headers, so every path that
 * answers a download out of it — ahead of the network, on a 304, offline, or for a file still on its
 * way — has to write the `content-disposition` the server would have, and they all write it here.
 */

/**
 * `/api/blobs/:id/content?…&download=1` as the plain content URL, or `undefined` for anything else.
 *
 * Only that one route and only that one parameter: this exists to undo a difference the client puts
 * in on purpose, not to make the copy answer approximately.
 */
export function withoutDownload(url: URL): string | undefined {
    if (!url.searchParams.has("download") || match("GET", url.pathname) !== "blobContent") {
        return undefined;
    }
    const plain = new URL(url);
    plain.searchParams.delete("download");
    return `${plain.pathname}${plain.search}`;
}

/**
 * The `content-disposition` the server would have sent for a blob saved through `url`: an
 * attachment named after the container it was asked through, from this machine's copy of that
 * container.
 *
 * It was a bare `attachment`, on the grounds that the name was not knowledge this side had —
 * which stopped being true when the copy began holding every container (ADR 0103). A browser
 * never noticed, because the shell's link carries a `download` attribute with the name in it; an
 * Android WebView's download listener is handed only the URL and these headers, and saved every
 * file as `content.bin` (reported 2026-10-06). The blob id is the server's own fallback for a
 * container with no title, and is this one's for a container the copy does not hold.
 */
export async function savedAs(ctx: OriginContext, url: URL, contentType?: string): Promise<Record<string, string>> {
    const blobId = /^\/api\/blobs\/([^/]+)\/content$/.exec(url.pathname)?.[1] ?? "download";
    const containerId = url.searchParams.get("containerId");
    let title: string | undefined;
    try {
        // The model and not the response cache: the shell no longer fetches a container by id,
        // so the cache holds only the ones this machine made (`store/containers.ts`).
        title = containerId ? (await ctx.options.model?.get(containerId))?.title : undefined;
    } catch (error) {
        ctx.options.log.warn({ err: error, containerId }, "the local copy could not name a download");
    }
    return { "content-disposition": blobContentDisposition(title, decodeURIComponent(blobId), true, contentType) };
}

/**
 * The name a download asked for with `&download=1` is saved under, for an answer out of the copy:
 * nothing for any other request.
 *
 * The copy keeps the bytes and the type and not the headers, and the proxy stores what it forwards
 * — so from the second time a file was saved, its download was answered out of the copy (the
 * blob shortcut ahead of the network, a 304, or offline) with no `content-disposition`, and an
 * Android WebView saved it as `content.bin` again (reported 2026-10-07, after `savedAs` had
 * named only the one download nothing had stored).
 */
export async function downloadName(
    ctx: OriginContext,
    url: URL,
    contentType?: string
): Promise<Record<string, string>> {
    return withoutDownload(url) ? savedAs(ctx, url, contentType) : {};
}
