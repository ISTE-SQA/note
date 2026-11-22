import { z } from "zod";
import { idSchema } from "./ids.js";

/**
 * Export (Note.md D13, §5.2). A container's exportable projection leaves this product as **a MIME
 * type**, and there are two ways to produce one.
 *
 * **The render service** loads the container's printable projection in a headless browser and
 * photographs or paginates it. That is what a document, a table, a bibliography and a calendar month
 * are: things whose export is a picture of how they look, and whose layout only a browser knows.
 *
 * **The container type itself** answers for everything whose export is not a picture. An event *is*
 * an iCalendar object to every other system; a diagram *is* an SVG, because that is what its layout
 * engine already produced; a file *is* its own bytes, and a PNG of a PDF's first page is not a copy
 * of that PDF by any reading. Rendering those was not an approximation, it was the wrong answer in a
 * plausible shape.
 *
 * Both go through one job, one permission check and one blob, because the reason D13 made this a job
 * rather than a response is unchanged: an export must work with nobody watching. **Where** the type's
 * answer is computed is the type's manifest's to say (ADR 0006): the stored blob itself, the plugin's
 * own service (`container.export`), or — for what only a browser can lay out, and as the fallback for
 * a service that does not answer — the export page in the render service (`toExportBytes`). Never the
 * tab that asked, so a workflow and a person pressing a button reach the same door.
 *
 * What a type can produce is **a question, not a constant** — `ContainerTypeImpl.exportFormats()` is
 * a function per container. A file's answer is its own content type, which is not knowable until
 * there is a file; a diagram that failed to compile has no SVG to offer.
 */

/**
 * A MIME type, loosely. Validated for shape rather than against a registry: `text/calendar` and
 * `application/vnd.oasis.opendocument.text` are both real, a plugin may invent one for a format the
 * IANA has never heard of, and a platform that refuses those is a platform that decides what its
 * plugins are allowed to be. Parameters (`; charset=utf-8`) are not accepted — the type is an
 * identity here, and two spellings of one identity is a bug in every comparison that follows.
 */
export const mimeTypeSchema = z
    .string()
    .min(3)
    .max(255)
    .regex(/^[a-z]+\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i, "Expected a MIME type such as `application/pdf`");

/**
 * The two the **render service** can make out of any type's printable projection, whatever that
 * type is. Everything else on offer anywhere is a container type answering for itself.
 *
 * `image/svg+xml` is deliberately not here. Chromium rasterises or paginates and has no third mode,
 * and the alternative — digging an `<svg>` out of a page where every plugin draws inside a shadow
 * root — was a guess about which element is the drawing. A type that has a vector form already knows
 * it: Hylimo's layout engine emits one, and offering it from there is the honest version of what
 * this constant used to promise.
 */
export const renderedMimeTypes = ["application/pdf", "image/png"] as const;
export type RenderedMimeType = (typeof renderedMimeTypes)[number];

export const APPLICATION_PDF = "application/pdf";
export const IMAGE_PNG = "image/png";
export const IMAGE_SVG = "image/svg+xml";
export const TEXT_CALENDAR = "text/calendar";
export const TEXT_BIBTEX = "application/x-bibtex";

/**
 * What the platform falls back to when nobody expressed a preference. Every type can be printed.
 *
 * @alias A name of its own: that the default is PDF today is a decision, not an identity.
 */
export const DEFAULT_EXPORT_MIME_TYPE: string = APPLICATION_PDF;

/** Whether a type is one of the formats the render service produces. */
export function isRenderedMimeType(mimeType: string): mimeType is RenderedMimeType {
    return (renderedMimeTypes as readonly string[]).includes(mimeType);
}

/**
 * One thing a container can be turned into, as its type describes it.
 *
 * Offers are returned **in preference order, best first**, and that ordering is the whole of the
 * defaulting rule: a consumer that accepts several takes the first one it accepts. A number would
 * have said the same thing worse — two types would disagree about what `10` means, and a plugin
 * author would have to guess a scale — where an order is a list the type is already writing.
 */
export const exportOfferSchema = z.object({
    mimeType: mimeTypeSchema,
    /**
     * **Who makes the bytes.** `render` is the render service photographing or paginating the type's
     * `toExportable`; `type` is the container type answering for itself through `toExportBytes`.
     *
     * Declared rather than inferred from the MIME type, because the two overlap and the overlap is
     * the interesting case: a diagram's PDF should come from the browser, which keeps its vectors,
     * and a `file` holding a PDF must answer with **that** PDF rather than a printout of a viewer
     * showing it. Both are `application/pdf`; only the type can say which it means.
     *
     * A `render` offer must name something in {@link renderedMimeTypes} — those are the only two
     * Chromium has. It cannot be checked where the other manifest rules are, because this is answered
     * by a function in a browser bundle rather than declared in `plugin.json`; the export page checks
     * it instead, and fails the job naming the type and the format rather than timing out.
     */
    via: z.enum(["render", "type"]).default("render"),
    /**
     * The filename extension, without the dot. Named rather than derived: `text/calendar` is `ics`,
     * `image/svg+xml` is `svg`, and the subtype is the right answer for neither.
     */
    extension: z
        .string()
        .min(1)
        .max(16)
        .regex(/^[a-z0-9]+$/i, "An extension is letters and digits, without the dot"),
    /**
     * What a menu calls it — "PDF", "iCalendar", "The original file". Addressed to a person choosing
     * between two of these, so it says what they would get rather than what the type is.
     */
    label: z.string().min(1).max(80)
});

export type ExportOffer = z.infer<typeof exportOfferSchema>;

/**
 * The action a plugin's service answers to write an export it declared (`{ from: "service" }` in its
 * manifest, ADR 0006). Called by the platform as the person who asked, with `permission: "view"`.
 */
export const exportAction = "container.export";

export const containerExportRequestSchema = z.object({
    /** What to write — one of the types the manifest declared. */
    mimeType: mimeTypeSchema,
    /**
     * Who asked, as a page would read `ctx.platform.user`. The envelope carries only an id, and an
     * export can depend on the reader: an appointment of ours is organised by us.
     */
    requestedBy: z.object({ displayName: z.string(), email: z.string() })
});

export type ContainerExportRequest = z.infer<typeof containerExportRequestSchema>;

export const containerExportAnswerSchema = z.object({
    /**
     * The file, base64. The RPC door is JSON both ways; the formats a service writes are text a few
     * kilobytes long, and anything large is either already a blob (`{ from: "blob" }`) or a render.
     */
    data: z.string().min(1)
});

export type ContainerExportAnswer = z.infer<typeof containerExportAnswerSchema>;

/**
 * What a type that declares nothing offers: a print and a picture of its `toExportable`.
 *
 * PDF first, because a document, a table and a bibliography are all things somebody prints, and the
 * picture is for the places that cannot show a document — which say so by accepting `image/*` and
 * nothing else, and get the second entry.
 */
export const defaultExportOffers: readonly ExportOffer[] = [
    { mimeType: APPLICATION_PDF, via: "render", extension: "pdf", label: "PDF" },
    { mimeType: IMAGE_PNG, via: "render", extension: "png", label: "Picture" }
];

export const exportJobStatuses = ["queued", "running", "done", "failed"] as const;
export type ExportJobStatus = (typeof exportJobStatuses)[number];

export const createExportRequestSchema = z.object({
    /**
     * What to produce. Unvalidated against the container's own offers **here**, on purpose: only the
     * container type knows what it can make, that knowledge lives in a browser bundle, and this route
     * runs on a server that has never loaded one. A type asked for something it does not offer says
     * so on the export page, and the job fails with its refusal in `error` — which is the same path
     * every other "this cannot be exported" already took.
     */
    mimeType: mimeTypeSchema.default(DEFAULT_EXPORT_MIME_TYPE)
});

export type CreateExportRequest = z.infer<typeof createExportRequestSchema>;

export const exportJobSchema = z.object({
    id: idSchema,
    containerId: idSchema,
    mimeType: mimeTypeSchema,
    status: z.enum(exportJobStatuses),
    /** The rendered file, once there is one. Fetch it through the blob content route. */
    blobId: idSchema.nullable(),
    /** Set only on `failed`, and phrased for the person who asked, not for a log. */
    error: z.string().nullable(),
    createdAt: z.iso.datetime(),
    finishedAt: z.iso.datetime().nullable()
});

export type ExportJob = z.infer<typeof exportJobSchema>;

/**
 * Picks what to send, given what a container offers and what the far end will take.
 *
 * The rule in one line: **the container's order decides, the consumer's list filters**. An event
 * offers iCalendar before PDF because that is what an event is; mail accepts both; so an event mailed
 * anywhere goes as iCalendar without mail having to know what an event is. RocketChat accepts
 * pictures and PDFs and not iCalendar, so the same event goes there as a picture — not because
 * anything special-cased a calendar, but because that is the first offer that survived the filter.
 *
 * `accepts` may contain wildcards (`image/*`, `*\/*`), which is what lets a consumer say "anything
 * this type has" without enumerating formats invented after it was written.
 *
 * ## Why there is a second list
 *
 * **A wildcard cannot have a hole in it, and every real upload endpoint has one.** RocketChat accepts
 * pictures and refuses exactly one kind of picture: `image/svg+xml` is in its stock
 * `FileUpload_MediaTypeBlackList`, because an SVG is a document that can carry script. So "images,
 * except SVG" is not expressible in `accepts` at all — `image/*` matches SVG by construction, and
 * enumerating the raster types instead means a hardcoded guess that goes stale and is wrong on any
 * instance configured differently.
 *
 * It is not a special case for one server, either: allow-list plus deny-list is how RocketChat models
 * it (`FileUpload_MediaTypeWhiteList` / `…BlackList`, both readable without admin rights), and it is
 * the shape a mail gateway's attachment policy takes too. So the consumer says both, and a `rejects`
 * entry beats an `accepts` one — a deny list that could be overridden by a wildcard would not be one.
 */
export function negotiateExport(
    offers: readonly ExportOffer[],
    accepts: readonly string[],
    rejects: readonly string[] = []
): ExportOffer | undefined {
    return offers.find((offer) => acceptableExport(offer.mimeType, accepts, rejects));
}

/** Whether one MIME type survives both halves of a destination's policy. `rejects` wins. */
export function acceptableExport(
    mimeType: string,
    accepts: readonly string[],
    rejects: readonly string[] = []
): boolean {
    return (
        accepts.some((pattern) => mimeMatches(mimeType, pattern)) &&
        !rejects.some((pattern) => mimeMatches(mimeType, pattern))
    );
}

/** `image/png` against `image/png`, `image/*` or `*\/*`. Case-insensitive, as MIME types are. */
export function mimeMatches(mimeType: string, pattern: string): boolean {
    const [type, subtype] = mimeType.toLowerCase().split("/", 2);
    const [wantType, wantSubtype] = pattern.toLowerCase().split("/", 2);
    if (wantType === "*" && wantSubtype === "*") {
        return true;
    }
    return type === wantType && (wantSubtype === "*" || subtype === wantSubtype);
}

/**
 * A filename a mail server and a chat client will both accept, for a container called `title`.
 *
 * The extension is **not** appended when the title already ends in it, which is not a nicety: a `file`
 * container's title *is* its file name, so a PDF attached as itself arrived called `probe.pdf.pdf`.
 * Seen in a delivered mail rather than reasoned about — every other container type has a title that
 * is prose, and this is the one case where the two halves overlap.
 */
export function exportFilename(title: string, offer: ExportOffer): string {
    const stem = title.replace(/[/\\?%*:|"<>]/g, "-").slice(0, 80) || "Attachment";
    return stem.toLowerCase().endsWith(`.${offer.extension.toLowerCase()}`) ? stem : `${stem}.${offer.extension}`;
}
