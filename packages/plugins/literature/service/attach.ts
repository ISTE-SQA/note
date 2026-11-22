import { downloadPdf, type LookupDeps } from "./sources.js";
import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";

/**
 * Putting the paper under the citation (§7.10).
 *
 * A lookup that says where the PDF is has already done the hard part; this is the half that turns
 * "we know the address" into a file container somebody can open. It runs in the **service** rather
 * than in the browser for the ordinary reason — `arxiv.org` is a foreign origin and plugin code in
 * the browser may not reach one (D4) — and it writes through the platform API like every other
 * service, holding no credentials of its own.
 *
 * It is deliberately not a mirror. Nothing polls, nothing reconciles, and a source whose PDF failed
 * to arrive is a source with no file under it until somebody asks again; the citation is the state,
 * and the file is a thing that was fetched once.
 */

export interface AttachDeps {
    client: PluginServiceClient;
    lookup: LookupDeps;
    logger: Logger;
    /** How large a PDF this will pull down. Beyond it the source keeps its link and nothing else. */
    maxBytes: number;
}

export interface AttachResult {
    attached: boolean;
    /** What to say, whether or not anything was fetched. The UI shows this verbatim. */
    message: string;
    containerId?: string;
}

/**
 * The bytes are `safe`, and that is a decision rather than an oversight.
 *
 * §3.4's rule is "safe for what a person chose, unsafe for what arrived unbidden", and a paper
 * fetched because somebody pasted its identifier and pressed Add is the first of those: the file is
 * the thing they asked for, at the address the record gave, and greeting every imported paper with
 * "this file has not been marked safe" would be the platform doubting a choice it just carried out.
 * A mail attachment is the other case and stays unsafe.
 */
const safety = "safe";

/**
 * Downloads a PDF and files it under a source, reusing the file already there for the same name or
 * address.
 */
export async function attachPdf(
    containerId: string,
    url: string,
    filename: string,
    deps: AttachDeps
): Promise<AttachResult> {
    const name = safeName(filename);
    const existing = await findFile(deps.client, containerId, name, url);
    if (existing) {
        return { attached: false, message: `${existing.title} is already attached.`, containerId: existing.id };
    }

    const { bytes, contentType } = await downloadPdf(url, deps.lookup, deps.maxBytes);

    const container = await deps.client.createContainer({
        type: "file",
        parentId: containerId,
        title: name,
        icon: "file-text"
    });
    try {
        const blob = await deps.client.uploadBlob(container.id, bytes, { contentType, safety });
        await deps.client.updateContainer(container.id, {
            config: {
                blobId: blob.id,
                filename: name,
                contentType,
                size: bytes.byteLength,
                // Ours, not the file plugin's: where these bytes came from, so a second import of the
                // same paper recognises them even if somebody has renamed the row since.
                sourceUrl: url
            }
        });
    } catch (error) {
        // An empty file container is worse than no file container: it draws a drop zone under a paper
        // that looks as though somebody meant to put something there.
        await deps.client.deleteContainer(container.id).catch(() => undefined);
        throw error;
    }

    deps.logger.info(`attached ${name}`, { containerId, bytes: bytes.byteLength });
    return { attached: true, message: `Attached ${name}`, containerId: container.id };
}

/** The same paper, already here: by the name it would be given, or by where its bytes came from. */
async function findFile(
    client: PluginServiceClient,
    parentId: string,
    name: string,
    url: string
): Promise<Container | undefined> {
    for await (const child of client.iterateChildren(parentId, { limit: 100 })) {
        if (child.type !== "file") {
            continue;
        }
        const config = (child.config ?? {}) as { sourceUrl?: unknown; filename?: unknown };
        if (child.title === name || config.filename === name || config.sourceUrl === url) {
            return child;
        }
    }
    return undefined;
}

/**
 * A filename, from something a foreign server chose.
 *
 * `citation_pdf_url` is somebody else's path segment, and it becomes a container title and a
 * `content-disposition` on the way back out. Separators and control characters come out; the length
 * is bounded; and what is left always ends in `.pdf`, because a viewer picks its renderer from the
 * container's config and a reader picks theirs from the name.
 */
function safeName(filename: string): string {
    const cleaned = filename
        // eslint-disable-next-line no-control-regex -- removing them is exactly the point
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/[\\/:*?"<>|]/g, "-")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120);
    const base = cleaned.replace(/\.pdf$/i, "").trim();
    return `${base || "paper"}.pdf`;
}
