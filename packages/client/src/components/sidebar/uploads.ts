import { logger } from "@/lib/logger";
import { expanded, select, toggleExpanded } from "@/state/containers";
import { shellCapabilities } from "@/state/plugins";
import { toast } from "vue-sonner";

/**
 * Dropping files from the desktop onto a row of the tree (Note.md §6.2: "drop of external files
 * uploads into the target").
 *
 * The sidebar does not know what a file container is, and deliberately so. It asks the platform for
 * the `file.create` capability by name (§2.5) and gets `undefined` if nothing provides it — an
 * installation without the file plugin then says so once, rather than the tree growing a code path
 * that assumes a plugin it cannot see. The capability's provider does the whole job: create the
 * container, upload the bytes, point one at the other, and undo the container if the upload fails.
 */
const capabilityName = "file.create";

/** `dataTransfer.files` is empty during `dragover`; `types` is the only thing readable that early. */
export function carriesExternalFiles(transfer: DataTransfer | null): boolean {
    return transfer ? [...transfer.types].includes("Files") : false;
}

export async function uploadFilesInto(parentId: string, files: File[]): Promise<void> {
    if (files.length === 0) {
        return;
    }
    const capability = await shellCapabilities.get(capabilityName);
    if (!capability) {
        toast.error("Files cannot be stored here", {
            description: "No installed plugin provides a file container type."
        });
        return;
    }

    const label = files.length === 1 ? files[0].name : `${files.length} files`;
    const pending = toast.loading(`Uploading ${label}…`);
    let lastCreatedId: string | undefined;
    const failed: string[] = [];

    // Sequential rather than parallel: each upload is a digest, a PUT and a server-side read of the
    // object, and ten of those at once would compete for the same bandwidth and finish no sooner.
    for (const file of files) {
        try {
            // `containerId` is the parent, and is the argument the platform routes the call by; the
            // provider reads `parentId` for the same value because that is what it means to it.
            const result = (await capability.invoke({
                containerId: parentId,
                parentId,
                name: file.name,
                type: file.type,
                bytes: file
            })) as { containerId?: string } | undefined;
            lastCreatedId = result?.containerId ?? lastCreatedId;
        } catch (error) {
            failed.push(file.name);
            logger.warn(`could not upload ${file.name}`, error);
        }
    }

    toast.dismiss(pending);
    if (failed.length > 0) {
        toast.error(
            failed.length === files.length ? `Could not upload ${label}` : `Could not upload ${failed.length}`,
            {
                description: failed.join(", ")
            }
        );
    }
    if (!lastCreatedId) {
        return;
    }

    toast.success(files.length - failed.length === 1 ? `Uploaded ${files[0].name}` : `Uploaded ${label}`);
    // A collapsed target is opened, which also fetches its children. An expanded one is refreshed by
    // the `containerChanged` frame the creation produced — the same path every plugin-created
    // container arrives on.
    if (!expanded.has(parentId)) {
        toggleExpanded(parentId);
    }
    select(lastCreatedId);
}
