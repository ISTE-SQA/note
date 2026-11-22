import type { PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";

/**
 * A platform, as much of one as this plugin's service touches: containers in a map, content in
 * another, blobs counted.
 *
 * Shared by the mirror's tests and the drafts index's, because they are two halves of one service and
 * a second fake would be a second set of rules about what a container is — the sort of divergence that
 * lets a test pass against a platform the real one does not resemble.
 */

let nextId = 0;

export function fakePlatform() {
    const containers = new Map<string, Container>();
    const content = new Map<string, string>();
    /** Every listing this platform was asked for, so a test can assert a pass costs none. */
    const listings: string[] = [];
    const blobs: { containerId: string; bytes: number }[] = [];
    /** Every `mail.received` the mirror reported, so a test can ask what it announced and what it did not. */
    const fired: { triggerId: string; containerId: string; from: string }[] = [];

    const make = (input: Record<string, unknown>): Container => {
        const id = `c${++nextId}`;
        const container: Container = {
            id,
            type: String(input.type),
            pluginId: "dev.note.mail",
            parentId: (input.parentId as string | null) ?? null,
            sortKey: id,
            title: String(input.title ?? ""),
            icon: null,
            color: null,
            ownerId: "owner",
            config: (input.config as Record<string, unknown> | null) ?? null,
            linkTo: (input.linkTo as string | null) ?? null,
            hasChildren: false,
            permission: "edit",
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
            // What the writer claims about the upstream, kept and handed back (ADR 0184).
            sourceCreatedAt: (input.sourceCreatedAt as string | undefined) ?? null,
            sourceUpdatedAt: (input.sourceUpdatedAt as string | undefined) ?? null,
            deletedAt: null
        };
        containers.set(id, container);
        return container;
    };

    const client = {
        async *iterateByType(type: string) {
            for (const container of containers.values()) {
                // Deleted rows are left out, as they are from a listing: the platform keeps a
                // soft-deleted container readable by id and does not offer it to a walk.
                if (container.type === type && !container.deletedAt) {
                    yield container;
                }
            }
        },
        async *iterateChildren(parentId: string) {
            listings.push(parentId);
            for (const container of containers.values()) {
                // Deleted children are left out, as the platform's own listing leaves them out. It
                // matters: a draft that has just been thrown away is still *fetchable* by id — which
                // is how the service hears about it at all — and must not still be counted.
                if (container.parentId === parentId && !container.deletedAt) {
                    yield container;
                }
            }
        },
        async getContainer(id: string) {
            return containers.get(id)!;
        },
        /** `undefined` for an id this platform never had, as the real one answers a 404. */
        async findContainer(id: string) {
            return containers.get(id);
        },
        async getSecrets() {
            return { password: "hunter2" };
        },
        async createContainer(input: Record<string, unknown>) {
            return make(input);
        },
        async updateContainer(
            id: string,
            patch: {
                config?: Record<string, unknown>;
                sourceCreatedAt?: string | null;
                sourceUpdatedAt?: string | null;
            }
        ) {
            const existing = containers.get(id)!;
            const updated = {
                ...existing,
                config: patch.config ?? existing.config,
                // Kept, and left alone by a patch that says nothing about them (ADR 0184).
                sourceCreatedAt: patch.sourceCreatedAt === undefined ? existing.sourceCreatedAt : patch.sourceCreatedAt,
                sourceUpdatedAt: patch.sourceUpdatedAt === undefined ? existing.sourceUpdatedAt : patch.sourceUpdatedAt
            };
            containers.set(id, updated);
            return updated;
        },
        async moveContainer(id: string, request: { parentId: string | null }) {
            const existing = containers.get(id)!;
            const moved = { ...existing, parentId: request.parentId };
            containers.set(id, moved);
            return moved;
        },
        async deleteContainer(id: string) {
            const existing = containers.get(id);
            if (existing) {
                containers.set(id, { ...existing, deletedAt: new Date(0).toISOString() });
            }
        },
        async writeContent(id: string, text: string) {
            content.set(id, text);
            return text.length;
        },
        async fireTrigger(request: { triggerId: string; containerId: string; payload?: Record<string, unknown> }) {
            fired.push({
                triggerId: request.triggerId,
                containerId: request.containerId,
                from: String(request.payload?.from ?? "")
            });
        },
        async uploadBlob(containerId: string, bytes: Uint8Array) {
            blobs.push({ containerId, bytes: bytes.byteLength });
            return { id: `b${blobs.length}`, sha256: "x".repeat(64), size: bytes.byteLength } as never;
        }
    } as unknown as PluginServiceClient;

    return { client, containers, content, blobs, fired, make, listings };
}

export const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/** Containers of one type, in insertion order. Deleted ones are gone, as they are in a listing. */
export function ofType(platform: ReturnType<typeof fakePlatform>, type: string): Container[] {
    return [...platform.containers.values()].filter((container) => container.type === type && !container.deletedAt);
}
