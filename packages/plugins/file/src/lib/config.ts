import type { Container } from "@note/protocol";

/**
 * What a file container keeps in its `config` (§7.2). The bytes are in object storage; this is the
 * pointer to them plus the three facts a viewer needs before it has fetched anything — enough to
 * decide between an `<img>`, a PDF canvas and a typed card, and to draw the card without a round trip.
 *
 * The container's `title` is the file name and is authoritative for display; `filename` is kept here
 * as well so a download keeps its extension after somebody has renamed the container to "Contract".
 */
export interface FileConfig {
    blobId: string;
    filename: string;
    contentType: string;
    size: number;
    /**
     * A picture's own dimensions, when whatever created the container knew them.
     *
     * They are here for one reason: the bytes arrive a fetch after the container does, and a viewer
     * that knows the shape can hold the space open instead of collapsing and then jumping when the
     * image lands. Absent is fine and common — a file uploaded before this existed, or one that is
     * not an image at all.
     */
    width?: number;
    height?: number;
    /**
     * A still of a video, taken from it while it was being uploaded and stored as a blob of its own
     * beside it (role `poster`).
     *
     * A `<video>` shows nothing until it has fetched enough of the file to decode a frame, a phone's
     * WebView draws a grey play button in its place until then, and the render service — which has
     * no cookie for the player to send — never fetches it at all. The still is a small picture read
     * through the plugin API like any other, so all three have something to show at once. Absent for a
     * video this browser could not decode, and for every video uploaded before it existed.
     */
    posterBlobId?: string;
}

/**
 * Reads the config back off a container row, which is `Record<string, unknown>` on the wire and could
 * be anything at all — a hand-written API call, or a container created before this shape existed. A
 * container whose config does not parse is treated as one that has no blob yet, which is exactly the
 * empty state the view already knows how to render.
 */
function positive(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** A file container's config, read defensively; undefined when it names no blob. */
export function readFileConfig(container: Container): FileConfig | undefined {
    const config = container.config as Partial<FileConfig> | null | undefined;
    if (!config || typeof config.blobId !== "string" || config.blobId.length === 0) {
        return undefined;
    }
    return {
        blobId: config.blobId,
        filename: typeof config.filename === "string" && config.filename ? config.filename : container.title,
        contentType:
            typeof config.contentType === "string" && config.contentType
                ? config.contentType
                : "application/octet-stream",
        size: typeof config.size === "number" && Number.isFinite(config.size) ? config.size : 0,
        ...(positive(config.width) && positive(config.height) ? { width: config.width, height: config.height } : {}),
        ...(typeof config.posterBlobId === "string" && config.posterBlobId ? { posterBlobId: config.posterBlobId } : {})
    };
}

/**
 * The extension of a file name, without the dot, or undefined.
 *
 * Read off the name rather than derived from the content type, because the name is what somebody
 * uploaded and the subtype is a guess that is wrong exactly where it matters:
 * `application/vnd.openxmlformats-officedocument.wordprocessingml.document` is `docx`, and no rule
 * gets from one to the other. Bounded and alphanumeric so that what comes out can be put on the end
 * of a filename an attachment will carry.
 */
export function extensionOf(filename: string): string | undefined {
    const match = /\.([a-z0-9]{1,12})$/i.exec(filename.trim());
    return match ? match[1]!.toLowerCase() : undefined;
}

/** Whether a content type is a picture. */
export function isImage(contentType: string): boolean {
    return contentType.startsWith("image/");
}

/**
 * The extensions a video goes by, for a file whose type says nothing.
 *
 * A browser types a dropped `.mp4` as `video/mp4`, and a mail attachment from a stranger is as often
 * `application/octet-stream` with the extension as the only clue — the same reason
 * {@link officeFormat} reads the name. Which of these this browser can *play* is not decided here:
 * the player is asked, and a video it cannot decode becomes the card with the download.
 */
const videoExtensions = new Set(["mp4", "m4v", "webm", "mov", "ogv", "mkv", "3gp"]);

/** Whether a file is a video: by its type, or by its name when its type is no type at all. */
export function isVideo(contentType: string, filename = ""): boolean {
    const type = contentType.split(";", 1)[0]!.trim().toLowerCase();
    if (type.startsWith("video/")) {
        return true;
    }
    if (type !== "" && type !== "application/octet-stream") {
        return false;
    }
    const extension = extensionOf(filename);
    return extension !== undefined && videoExtensions.has(extension);
}

/**
 * PDFs are matched by type rather than by extension: the platform sets the content type from what the
 * uploader's browser reported, and that is also what it signs into the download URL, so it is the
 * value the rest of the pipeline agrees on.
 */
export function isPdf(contentType: string): boolean {
    return contentType === "application/pdf" || contentType === "application/x-pdf";
}

/** The Office formats the sandboxed viewer reads (ADR 0225), by what they are called. */
export type OfficeFormat = "docx" | "pptx" | "xlsx";

const officeTypes: Record<string, OfficeFormat> = {
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx"
};

/**
 * Which Office format a file is, or `undefined` for none. By its type first and its name second: an
 * upload is typed by whatever the sender's machine thought, and a mail attachment from a stranger is
 * as often `application/octet-stream` with a `.docx` on the end. Only a guess about which renderer
 * to try — the bytes decide, and a file that is not what its name says is a sentence, not a crash.
 */
export function officeFormat(contentType: string, filename = ""): OfficeFormat | undefined {
    const typed = officeTypes[contentType.split(";", 1)[0]!.trim().toLowerCase()];
    if (typed) {
        return typed;
    }
    const extension = /\.(docx|pptx|xlsx)$/i.exec(filename)?.[1]?.toLowerCase();
    return extension as OfficeFormat | undefined;
}

const units = ["B", "kB", "MB", "GB", "TB"];

/** Decimal units, because that is what every file manager and every storage bill uses. */
export function formatSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return "0 B";
    }
    const exponent = Math.min(units.length - 1, Math.floor(Math.log10(bytes) / 3));
    const value = bytes / 1000 ** exponent;
    return `${exponent === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[exponent]}`;
}
