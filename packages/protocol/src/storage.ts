import { z } from "zod";

/**
 * What an account holds on the server, by container type (ADR 0163).
 *
 * **Owned, not readable.** A container somebody shared with you is stored on their account and is
 * counted there; it costs you nothing on the server. It may well cost you disk on a desktop app's
 * local copy, which is the other half of Settings → Storage and is answered by that app, not here.
 */
const bytes = z.number().int().nonnegative();

export const storageTypeUsageSchema = z.object({
    type: z.string(),
    containers: z.number().int().nonnegative(),
    /** The CRDT documents: updates and snapshots, a container's content and, for a root, its tree. */
    documentBytes: bytes,
    /** The files the containers of this type reference, counted once per reference. */
    fileBytes: bytes
});

export type StorageTypeUsage = z.infer<typeof storageTypeUsageSchema>;

export const accountStorageSchema = z.object({
    /** Containers that are not in the trash, one entry per type that has any, largest first. */
    types: z.array(storageTypeUsageSchema),
    /** What is in the trash: still stored until the retention sweep purges it. */
    trash: z.object({ containers: z.number().int().nonnegative(), documentBytes: bytes, fileBytes: bytes }),
    /**
     * The files once each. `fileBytes` above counts a file per container that references it, which is
     * the right attribution by type and over-states the bucket; this is what the objects actually are.
     */
    files: z.object({ count: z.number().int().nonnegative(), bytes }),
    /** When this was answered. Every figure is exact at that moment — nothing here is an estimate. */
    measuredAt: z.iso.datetime()
});

export type AccountStorage = z.infer<typeof accountStorageSchema>;
