import type { PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { MailMirror } from "../service/mirror.js";
import type { MailMessage, MailProvider } from "../service/provider.js";

/**
 * The mirror, against a mailbox that is an array and a platform that is a Map.
 *
 * Everything worth testing here is a rule about *repetition*: the mirror runs again after every
 * restart, after every poll, and whenever somebody presses "Check now", so the interesting question is
 * never "does one pass work" but "what does the second pass do". Both bugs this file pins down were
 * found by running it twice in a browser rather than once.
 */

let nextId = 0;

/** A platform, as much of one as the mirror touches. Containers in a map, content in another. */
function fakePlatform() {
    const containers = new Map<string, Container>();
    const content = new Map<string, string>();
    const blobs: { containerId: string; bytes: number }[] = [];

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
            return { password: "hunter2" };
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
        async uploadBlob(containerId: string, bytes: Uint8Array) {
            blobs.push({ containerId, bytes: bytes.byteLength });
            return { id: `b${blobs.length}`, sha256: "x".repeat(64), size: bytes.byteLength } as never;
        }
    } as unknown as PluginServiceClient;

    return { client, containers, content, blobs, make };
}

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function message(uid: number, subject: string, extra: Partial<MailMessage> = {}): MailMessage {
    return {
        uid,
        messageId: `<${uid}@note.test>`,
        inReplyTo: undefined,
        references: [],
        subject,
        from: { name: "Bob", address: "bob@note.test" },
        to: [{ name: "Alice", address: "alice@note.test" }],
        cc: [],
        date: new Date(1_700_000_000_000 + uid).toISOString(),
        markdown: `body of ${uid}`,
        attachments: [],
        seen: false,
        ...extra
    };
}

/**
 * A mailbox with one folder, recording what was asked of it.
 *
 * `uidValidity` is mutable so a test can do what a real server does when it is rebuilt: change it,
 * and start the uids again from 1.
 */
function fakeProvider(messages: MailMessage[], uidValidity = 1) {
    const asked: (number | undefined)[] = [];
    const state = { messages, uidValidity };
    const provider: MailProvider = {
        listFolders: async () => [{ path: "INBOX", name: "INBOX", noSelect: false }],
        fetchRecent: async (_path, limit, cursor) => {
            // The provider's own rule, mirrored from `imap.ts`: a mark taken under a different
            // validity is not a mark at all.
            const sinceUid = cursor && cursor.uidValidity === state.uidValidity ? cursor.uid : undefined;
            asked.push(sinceUid);
            return {
                messages: state.messages.filter((entry) => !sinceUid || entry.uid > sinceUid).slice(-limit),
                uidValidity: state.uidValidity
            };
        },
        send: async () => undefined,
        close: async () => undefined
    };
    return { provider, asked, state };
}

function mirrorFor(platform: ReturnType<typeof fakePlatform>, provider: MailProvider): MailMirror {
    return new MailMirror({ client: platform.client, logger: silent, connect: () => provider });
}

function accountIn(platform: ReturnType<typeof fakePlatform>): Container {
    return platform.make({
        type: "mail-account",
        parentId: null,
        title: "Alice",
        config: { address: "alice@note.test", host: "imap.test", username: "alice", recent: 20 }
    });
}

describe("mirroring a mailbox", () => {
    it("creates a folder, a thread and a message, and writes the body", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeProvider([message(1, "Quokka sighting")]);

        await mirrorFor(platform, provider).syncAccount(account.id);

        const types = [...platform.containers.values()].map((container) => container.type);
        expect(types).toContain("mail-folder");
        expect(types).toContain("mail-thread");
        expect(types).toContain("mail-message");
        expect([...platform.content.values()]).toEqual(["body of 1"]);
    });

    it("puts a reply in the thread it answers, and an unrelated mail in its own", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeProvider([
            message(1, "Quokka sighting"),
            message(2, "Re: Quokka sighting", { references: ["<1@note.test>"], inReplyTo: "<1@note.test>" }),
            // Same subject, no References: a different conversation that happens to share a first line.
            message(3, "Re: Quokka sighting")
        ]);

        await mirrorFor(platform, provider).syncAccount(account.id);

        const threads = [...platform.containers.values()].filter((container) => container.type === "mail-thread");
        expect(threads).toHaveLength(2);
        const messages = [...platform.containers.values()].filter((container) => container.type === "mail-message");
        const byThread = new Map<string, number>();
        for (const entry of messages) {
            byThread.set(entry.parentId!, (byThread.get(entry.parentId!) ?? 0) + 1);
        }
        expect([...byThread.values()].sort()).toEqual([1, 2]);
    });

    it("asks only for what is new the second time, and creates nothing twice", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, asked } = fakeProvider([message(1, "One"), message(2, "Two")]);
        const mirror = mirrorFor(platform, provider);

        await mirror.syncAccount(account.id);
        const afterFirst = platform.containers.size;
        await mirror.syncAccount(account.id);

        expect(asked).toEqual([undefined, 2]);
        expect(platform.containers.size).toBe(afterFirst);
    });

    it("starts again when the server says the uids it had are no longer valid", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, asked, state } = fakeProvider([message(1, "One"), message(2, "Two")]);
        const mirror = mirrorFor(platform, provider);

        await mirror.syncAccount(account.id);

        // The mailbox is rebuilt underneath us: new validity, and uids counting from 1 again. This is
        // what a restarted GreenMail does, and what a restored Exchange mailbox does.
        // Different mails, so different `Message-ID`s: reusing them would be a mailbox restored from
        // backup, where the mirror is *right* to recognise them and store nothing twice.
        state.uidValidity = 2;
        state.messages = [
            message(1, "Three", { messageId: "<three@note.test>" }),
            message(2, "Four", { messageId: "<four@note.test>" })
        ];
        await mirror.syncAccount(account.id);

        // The second pass asked from the beginning rather than from a mark that no longer means
        // anything — without this the mirror goes silent for ever and looks like an empty mailbox.
        expect(asked).toEqual([undefined, undefined]);
        const subjects = [...platform.containers.values()]
            .filter((container) => container.type === "mail-message")
            .map((container) => container.title)
            .sort();
        expect(subjects).toEqual(["Four", "One", "Three", "Two"]);

        // And the new mark is stored under the new validity, so the *third* pass is incremental
        // again rather than re-reading the window every minute.
        await mirror.syncAccount(account.id);
        expect(asked).toEqual([undefined, undefined, 2]);
    });

    it("stores an attachment once, and finishes one a failed pass left behind", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const withFile = message(1, "Invoice", {
            attachments: [{ filename: "invoice.txt", contentType: "text/plain", content: new Uint8Array([1, 2, 3]) }]
        });
        const { provider } = fakeProvider([withFile]);
        const mirror = mirrorFor(platform, provider);

        await mirror.syncAccount(account.id);
        expect(platform.blobs).toHaveLength(1);

        // Wind the folder back, as a pass that died before advancing its mark would leave it. The
        // message is already there; the attachment must not be stored a second time.
        const folder = [...platform.containers.values()].find((container) => container.type === "mail-folder")!;
        await platform.client.updateContainer(folder.id, { config: { path: "INBOX" } });
        await mirror.syncAccount(account.id);

        expect(platform.blobs).toHaveLength(1);
        const files = [...platform.containers.values()].filter((container) => container.type === "file");
        expect(files).toHaveLength(1);
    });

    it("runs one pass per account however many ask at once", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, asked } = fakeProvider([message(1, "One")]);
        const mirror = mirrorFor(platform, provider);

        // The poll timer, a reconnect and "Check now", all at the same moment. Three passes would each
        // see no message stored and each store one.
        await Promise.all([
            mirror.syncAccount(account.id),
            mirror.syncAccount(account.id),
            mirror.syncAccount(account.id)
        ]);

        expect(asked).toHaveLength(1);
        const messages = [...platform.containers.values()].filter((container) => container.type === "mail-message");
        expect(messages).toHaveLength(1);
    });
});
