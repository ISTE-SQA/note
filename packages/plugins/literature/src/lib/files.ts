import type { ContainerContext } from "@note/plugin-api";

/**
 * Putting files under a source — the PDF, the supplementary material, the scan of a page (§7.10).
 *
 * This plugin stores no bytes itself and knows nothing about PDFs. It asks the platform for the
 * `file.create` capability by name (§2.5) — the same one the sidebar uses when files are dropped on
 * a row — and the file plugin does the whole job: create the container, upload the bytes, point one
 * at the other, and undo the container if the upload fails. An installation without the file plugin
 * gets a message rather than a broken drop zone.
 */

const capabilityName = "file.create";

export interface UploadOutcome {
    added: number;
    failed: string[];
    /** True when nothing provides `file.create` — a different thing from "every upload failed". */
    unsupported: boolean;
}

/**
 * Uploads dropped files through the file plugin's `file.create`, saying how many went, which failed,
 * and whether the capability is there at all.
 */
export async function uploadInto(ctx: ContainerContext, files: readonly File[]): Promise<UploadOutcome> {
    if (files.length === 0) {
        return { added: 0, failed: [], unsupported: false };
    }
    const capability = await ctx.capabilities.get(capabilityName);
    if (!capability) {
        return { added: 0, failed: [], unsupported: true };
    }

    const failed: string[] = [];
    let added = 0;

    // Sequential, like the sidebar's: each upload is a digest, a PUT and a server-side read of the
    // object, and several at once would share the same bandwidth and finish no sooner.
    for (const file of files) {
        try {
            await capability.invoke({
                containerId: ctx.containerId,
                parentId: ctx.containerId,
                name: file.name,
                type: file.type,
                bytes: file
            });
            added += 1;
        } catch (error) {
            failed.push(file.name);
            ctx.log.warn(`could not attach ${file.name}`, { error: String(error) });
        }
    }
    return { added, failed, unsupported: false };
}

/** Whether a `dragleave` left the element listening for it, rather than moving onto something inside it. */
export function leftDropTarget(event: DragEvent): boolean {
    return !(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null);
}

/** `dataTransfer.files` is empty during `dragover`; `types` is the only thing readable that early. */
export function carriesFiles(transfer: DataTransfer | null): boolean {
    return transfer ? [...transfer.types].includes("Files") : false;
}
