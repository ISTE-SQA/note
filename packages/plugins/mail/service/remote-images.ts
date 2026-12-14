import { safePublicFetch } from "@note/plugin-sdk-server";
import { configOf, type Container, type PluginRpcEnvelope } from "@note/protocol";
import type { MailContext } from "./context.js";

/**
 * A message's remote images, fetched from the server on request — the `loadImages` handler and the
 * guards it rests on: the allowlist read from the message's own HTML, the public-address fetch, the
 * size and count bounds, and the files that make a second look free.
 *
 * A module of its own because it is an SSRF guard as much as a feature, and the whole of it reads
 * best in one place.
 */

/** Bounds on fetching a message's remote images, so one click cannot become an unbounded crawl. */
const MAX_IMAGES = 40;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 10_000;

/** One image stored under a message: the address it was fetched from, and the file that holds it. */
interface LoadedImage {
    url: string;
    blobId: string;
    containerId: string;
}

/**
 * A name for an image fetched out of a mail body.
 *
 * The last path segment when the URL has one worth reading, and the content type's extension when it
 * does not — tracking pixels are routinely `/p?id=8f2a1c` and would otherwise all be called the same
 * thing. It is a label on a container in a tree, so it has to be legible before it has to be exact.
 */
function imageNameFrom(url: string, contentType: string): string {
    const extension = contentType.split("/")[1]?.split(";")[0]?.trim() || "img";
    try {
        const name = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "");
        if (/\.[a-z0-9]{2,4}$/i.test(name) && name.length <= 80) {
            return name;
        }
        return `${new URL(url).hostname}.${extension}`;
    } catch {
        return `image.${extension}`;
    }
}

/**
 * The remote image addresses a message's own HTML actually contains.
 *
 * This is the allowlist `loadImages` intersects a request against, and the reason it is read from the
 * stored blob rather than taken from the caller is spelled out there: the request payload is the
 * browser's, and a plugin service that fetches whatever it is handed is an SSRF.
 *
 * Matched with a regular expression rather than parsed. That is deliberate and it is safe *because of
 * what this set is used for*: it only ever narrows. A pattern that misses an address means one image
 * does not load — a cosmetic failure the reader can see — where a parser bug in the other direction
 * would mean fetching something the sender never wrote. There is no DOM in this process to parse it
 * with anyway, and a dependency for one regex would be a dependency in an SSRF guard's path.
 *
 * A message with no stored HTML has no remote images: a plain-text mail cannot carry one.
 */
async function remoteImagesOf(context: MailContext, container: Container): Promise<Set<string>> {
    const htmlBlobId = configOf(container).htmlBlobId;
    if (typeof htmlBlobId !== "string" || htmlBlobId.length === 0) {
        return new Set();
    }
    let html: string;
    try {
        html = new TextDecoder().decode(await context.client.readBlob(htmlBlobId, container.id));
    } catch (error) {
        context.logger.warn(`could not read the stored html of ${container.id}`, error);
        return new Set();
    }

    const found = new Set<string>();
    // `src` on an `<img>`, in either quoting style. `srcset` is not read: the sanitiser in the browser
    // does not honour it either, so an address that only appears there is one nothing would draw.
    const pattern = /<img\b[^>]*?\bsrc\s*=\s*("([^"]*)"|'([^']*)')/gi;
    for (const match of html.matchAll(pattern)) {
        const raw = (match[2] ?? match[3] ?? "").trim();
        // The same normalisation the browser-side sanitiser applies, so the two sets are keyed alike:
        // a protocol-relative address is https, and anything else remote is already absolute.
        const url = raw.startsWith("//") ? `https:${raw}` : raw;
        if (/^https?:\/\//i.test(url)) {
            found.add(url);
        }
    }
    return found;
}

/** The remote images this message already holds as files, by the address each was fetched from. */
async function storedImagesOf(
    context: MailContext,
    container: Container
): Promise<Map<string, { blobId: string; containerId: string }>> {
    const stored = new Map<string, { blobId: string; containerId: string }>();
    for await (const child of context.client.iterateChildren(container.id)) {
        const config = (child.config as Record<string, unknown> | null) ?? {};
        if (typeof config.remoteUrl === "string" && typeof config.blobId === "string") {
            stored.set(config.remoteUrl, { blobId: config.blobId, containerId: child.id });
        }
    }
    return stored;
}

/**
 * One remote image of `container`, fetched from here and stored as a file under it — or nothing when
 * the answer is not an image, is too large, or does not come (logged).
 */
async function fetchImage(context: MailContext, container: Container, url: string): Promise<LoadedImage | undefined> {
    try {
        // `safePublicFetch`, not `fetch`: a public address only, checked against what the
        // hostname *resolves to* rather than how it is spelled, and re-checked on every
        // redirect hop — a public host answering `302 http://169.254.169.254/` is
        // otherwise all it takes to undo the check on the first one.
        const response = await safePublicFetch(url, {
            // Nothing that identifies the reader. A mail client that sends its user agent
            // and a referrer here has told the sender most of what the pixel was for.
            headers: { accept: "image/*" },
            referrer: "",
            signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS)
        });
        const type = response.headers.get("content-type") ?? "application/octet-stream";
        if (!response.ok || !type.startsWith("image/")) {
            return undefined;
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > MAX_IMAGE_BYTES) {
            return undefined;
        }
        // A container of its own, exactly like an attachment. Once these bytes have
        // been fetched they are *ours*: stored where every other byte in this product is
        // stored, permissioned like the message they belong to, and — the point — never
        // asked of the sender again. `remoteUrl` is what makes that reusable, and is how
        // the reader knows this file is a picture from the body rather than an enclosure.
        const file = await context.client.createContainer({
            type: "file",
            parentId: container.id,
            title: imageNameFrom(url, type)
        });
        const blob = await context.client.uploadBlob(file.id, bytes, {
            contentType: type,
            safety: "unsafe"
        });
        await context.client.updateContainer(file.id, {
            config: {
                blobId: blob.id,
                filename: imageNameFrom(url, type),
                contentType: type,
                size: bytes.byteLength,
                remoteUrl: url
            }
        });
        return { url, blobId: blob.id, containerId: file.id };
    } catch (error) {
        // One image that will not load is one image that will not load. The rest of the
        // mail is worth showing, and a dead URL in a mail from 2019 is the normal case.
        context.logger.warn(`could not fetch a remote image for ${container.id}`, error);
    }
    return undefined;
}

/**
 * The remote images of one message, fetched **here** because the browser must not.
 *
 * A remote image in a mail is a read receipt: requesting it tells the sender that the mail was
 * opened, when, and from which address. The reader holds them back until a person asks, and
 * this is what "asking" does — the fetch happens from the server, so what the far end learns
 * is that some server somewhere pulled an image, with no cookie, no referrer and no user
 * agent's worth of fingerprint.
 *
 * What comes back is blob ids, not bytes: the image is stored against the message like every
 * other byte in this product, marked unsafe like anything nobody chose to receive, and the
 * reader inlines it from there.
 */
export async function loadImages(
    context: MailContext,
    envelope: PluginRpcEnvelope
): Promise<{ images: LoadedImage[] }> {
    const payload = (envelope.payload ?? {}) as { urls?: string[] };
    const container = await context.client.getContainer(envelope.containerId);
    if (container.type !== "mail-message") {
        throw new Error("loadImages must be called on a mail message");
    }

    // **The message decides which addresses exist; the request only chooses among them.**
    //
    // This used to take `payload.urls` at its word, and `payload` is whatever the browser
    // sent — the platform types it `unknown` and forwards it verbatim, because what a
    // plugin's arguments mean is the plugin's business. So "load this mail's images" was in
    // fact "make the mail service, which runs inside the deployment's network, issue a GET to
    // any address you name". That is an SSRF with a plugin service as the deputy, available
    // to any approved account with a mailbox of its own.
    //
    // So the candidate set is read back out of the message's own stored HTML, and the
    // requested list is intersected with it rather than trusted. An address the sender never
    // wrote is not an address this will fetch, whatever the caller says.
    const declared = await remoteImagesOf(context, container);
    const asked = (payload.urls ?? []).filter((url) => /^https?:\/\//i.test(url));
    // Bounded on purpose: a mail with two hundred tracking pixels must not become two hundred
    // outbound requests because somebody clicked once.
    const urls = (asked.length > 0 ? asked.filter((url) => declared.has(url)) : [...declared]).slice(0, MAX_IMAGES);
    if (asked.length > urls.length) {
        context.logger.warn(
            `ignored ${asked.length - urls.length} image address(es) that ${container.id} does not contain`
        );
    }
    const images: LoadedImage[] = [];

    // What this message already has. A second reading of the same mail must not be a second
    // request to the sender's server: the first one is the read receipt, and every one after
    // it says "opened again, at this time" just as loudly.
    const stored = await storedImagesOf(context, container);

    for (const url of urls) {
        const already = stored.get(url);
        if (already) {
            images.push({ url, ...already });
            continue;
        }
        const image = await fetchImage(context, container, url);
        if (image) {
            images.push(image);
        }
    }

    // The decision itself, recorded on the message: somebody looked at this mail and said its
    // pictures were worth loading. The stored files are what the reader draws from, and this is
    // what says the question was asked and answered — including for the images that failed,
    // which must not turn into a bar that reappears for ever.
    //
    // Read again before it is written: the images took seconds, and the message read at the top may
    // since have been marked read — writing that copy back would make the mail unread again, and no
    // flag pass would ever notice, because the server's flags have not moved.
    if (images.length > 0) {
        const current = await context.client.getContainer(container.id);
        await context.client.updateContainer(current.id, {
            config: { ...configOf(current), imagesLoaded: true }
        });
    }
    return { images };
}
