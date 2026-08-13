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

/**
 * How big a picture is, measured before it is uploaded.
 *
 * Recorded in the container's config so that every later view of it can hold the right amount of
 * space open while the bytes are being fetched, instead of collapsing to nothing and pushing the page
 * down when they arrive. It is measured here because this is the one moment the file is in hand.
 *
 * Undefined for anything that is not a picture, or that the browser cannot decode — a failure to
 * measure is not a failure to upload.
 */
export async function imageSize(file: Blob): Promise<{ width: number; height: number } | undefined> {
    if (!file.type.startsWith("image/") || typeof createImageBitmap !== "function") {
        return undefined;
    }
    try {
        const bitmap = await createImageBitmap(file);
        const size = { width: bitmap.width, height: bitmap.height };
        bitmap.close();
        return size.width > 0 && size.height > 0 ? size : undefined;
    } catch {
        // An SVG, or a format this browser will not decode. The viewer falls back to a plain box.
        return undefined;
    }
}
