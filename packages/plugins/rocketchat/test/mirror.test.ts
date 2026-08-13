import type { PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { ChatMirror } from "../service/mirror.js";
import type { ChatMessage, ChatSource } from "../service/source.js";

/**
 * The chat mirror against a fake server, testing the same properties as mail's: what the *second*
 * pass does, that nothing bulk-loads, and that three passes at once behave as one.
 */

let nextId = 0;

function fakePlatform() {
    const containers = new Map<string, Container>();
    const content = new Map<string, string>();

    const make = (input: Record<string, unknown>): Container => {
        const id = `c${++nextId}`;
        const container: Container = {
            id,
            type: String(input.type),
            pluginId: "dev.note.rocketchat",
            parentId: (input.parentId as string | null) ?? null,
            sortKey: id,
            title: String(input.title ?? ""),
            icon: (input.icon as string | null) ?? null,
            ownerId: "owner",
            config: (input.config as Record<string, unknown> | null) ?? null,
            linkTo: null,
            hasChildren: false,
            permission: "edit",
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
            deletedAt: null
        };
        containers.set(id, container);
        return container;
    };

    const client = {
        async *iterateByType(type: string) {
            for (const container of containers.values()) {
                if (container.type === type) {
                    yield container;
                }
            }
        },
        async *iterateChildren(parentId: string) {
            for (const container of containers.values()) {
                if (container.parentId === parentId) {
                    yield container;
                }
            }
        },
        async getContainer(id: string) {
            return containers.get(id)!;
        },
        async getSecrets() {
            return { password: "secret" };
        },
        async createContainer(input: Record<string, unknown>) {
            return make(input);
        },
        async updateContainer(id: string, patch: { config?: Record<string, unknown> }) {
            const existing = containers.get(id)!;
            const updated = { ...existing, config: patch.config ?? existing.config };
            containers.set(id, updated);
            return updated;
        },
        async writeContent(id: string, text: string) {
            content.set(id, text);
            return text.length;
        },
        async uploadBlob() {
            return { id: "b1" } as never;
        }
    } as unknown as PluginServiceClient;

    return { client, containers, content, make };
}

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function message(id: string, at: string, markdown: string, extra: Partial<ChatMessage> = {}): ChatMessage {
    return {
        id,
        at,
        authorId: "u1",
        authorName: "Anna",
        markdown,
        file: undefined,
        system: false,
        ...extra
    };
}

function fakeSource(messages: ChatMessage[]) {
    const asked: (string | undefined)[] = [];
    const source: ChatSource = {
        listChannels: async () => [{ id: "GENERAL", name: "general", kind: "c" }],
        fetchRecent: async (_channelId, limit, since) => {
            asked.push(since);
            return messages.filter((entry) => !since || entry.at > since).slice(-limit);
        },
        fetchFile: async (file) => ({
            filename: file.name,
            contentType: file.contentType,
            content: new Uint8Array([1, 2, 3])
        }),
        send: async () => undefined,
        close: async () => undefined
    };
    return { source, asked };
}

function serverIn(platform: ReturnType<typeof fakePlatform>): Container {
    return platform.make({
        type: "rocketchat-server",
        parentId: null,
        title: "Chat",
        config: { url: "http://chat.test", username: "anna", recent: 50 }
    });
}

function mirrorFor(platform: ReturnType<typeof fakePlatform>, source: ChatSource): ChatMirror {
    return new ChatMirror({ client: platform.client, logger: silent, connect: () => source });
}

describe("mirroring a chat server", () => {
    it("makes a channel and its messages, and writes each body", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "Morning"),
            message("m2", "2026-08-01T10:01:00.000Z", "Coffee?")
        ]);

        await mirrorFor(platform, source).syncServer(server.id);

        const channels = [...platform.containers.values()].filter((c) => c.type === "rocketchat-channel");
        expect(channels).toHaveLength(1);
        expect(channels[0]!.icon).toBe("hash");
        expect([...platform.content.values()]).toEqual(["Morning", "Coffee?"]);
    });

    it("titles a message with its own first line, so the tree can tell two apart", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "Deploy is out\nsecond line")]);

        await mirrorFor(platform, source).syncServer(server.id);

        const stored = [...platform.containers.values()].find((c) => c.type === "rocketchat-message");
        expect(stored!.title).toBe("Deploy is out");
    });

    it("skips join and leave notices, and still moves past them", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, asked } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "anna", { system: true }),
            message("m2", "2026-08-01T10:01:00.000Z", "Hello")
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        await mirror.syncServer(server.id);

        expect([...platform.content.values()]).toEqual(["Hello"]);
        // The second pass starts after the newest message it saw, notice included.
        expect(asked).toEqual([undefined, "2026-08-01T10:01:00.000Z"]);
    });

    it("asks only for what is new, and never for everything", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, asked } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "One"),
            message("m2", "2026-08-01T10:05:00.000Z", "Two")
        ]);
        const mirror = mirrorFor(platform, source);

        await mirror.syncServer(server.id);
        const after = platform.containers.size;
        await mirror.syncServer(server.id);

        expect(asked).toEqual([undefined, "2026-08-01T10:05:00.000Z"]);
        expect(platform.containers.size).toBe(after);
    });

    it("keeps an uploaded file, because the server will not", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source } = fakeSource([
            message("m1", "2026-08-01T10:00:00.000Z", "Here it is", {
                file: { id: "f1", name: "notes.pdf", contentType: "application/pdf" }
            })
        ]);

        await mirrorFor(platform, source).syncServer(server.id);

        const files = [...platform.containers.values()].filter((c) => c.type === "file");
        expect(files.map((file) => file.title)).toEqual(["notes.pdf"]);
    });

    it("runs one pass per server however many ask at once", async () => {
        const platform = fakePlatform();
        const server = serverIn(platform);
        const { source, asked } = fakeSource([message("m1", "2026-08-01T10:00:00.000Z", "One")]);
        const mirror = mirrorFor(platform, source);

        await Promise.all([mirror.syncServer(server.id), mirror.syncServer(server.id), mirror.syncServer(server.id)]);

        expect(asked).toHaveLength(1);
        expect([...platform.containers.values()].filter((c) => c.type === "rocketchat-message")).toHaveLength(1);
    });
});
