import type { ContainerContext } from "@note/plugin-api";

/**
 * How an image is shown: read through the plugin API, handed to the `<img>` as an object URL.
 *
 * Pointing the element straight at `/api/blobs/…/content` cannot work — the route authenticates by
 * bearer token, the access token lives in memory rather than in a cookie, and an `<img>` carries no
 * headers. The presigned URL *could* be asked for and used directly (`ctx.blobs.link`), and that is
 * what the download button does. An image goes the other way on purpose: the fetch runs through the
 * platform, so a permission revoked a minute ago stops the next render, where a signature issued
 * before the revocation would keep serving bytes until it lapsed.
 *
 * `img-src blob:` is what makes the object URL legal, and it was already in the policy for this.
 *
 * The caller owns the returned URL and must `URL.revokeObjectURL` it.
 */
export async function objectUrlForBlob(ctx: ContainerContext, blobId: string, contentType: string): Promise<string> {
    const bytes = await ctx.blobs.bytes(blobId, ctx.containerId);
    return URL.createObjectURL(new Blob([bytes], { type: contentType }));
}
