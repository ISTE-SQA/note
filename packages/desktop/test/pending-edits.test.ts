import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Container } from "@note/protocol";
import { createLogger } from "../src/logger.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalDatabase } from "../src/store/database.js";
import { ContainerModel } from "../src/store/model.js";
import { Outbox } from "../src/store/outbox.js";
import { withPendingEdits } from "../src/store/pending-edits.js";
import { Projection } from "../src/store/projection.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { tempDir } from "./harness/tmp.js";

/**
 * A change made with no server stays made on this machine until it is delivered (ADR 0042), whatever
 * the server says about the container meanwhile.
 *
 * The case that found it: a chat message sent offline, whose "sending" lives on its draft. The
 * reconnection's catch-up re-delivered the draft as the server had it, and the message vanished from
 * the room until the courier's next sweep delivered the write.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

const draftId = "01a00000-0000-7000-8000-00000000d0af";
const roomId = "01a00000-0000-7000-8000-000000000400";

function draft(config: Record<string, unknown> | null): Container {
    return {
        id: draftId,
        type: "rocketchat-draft",
        pluginId: "dev.note.rocketchat",
        parentId: roomId,
        sortKey: "a0",
        title: "Draft message",
        icon: null,
        color: null,
        ownerId: "01a00000-0000-7000-8000-0000000000aa",
        config,
        linkTo: null,
        hasChildren: false,
        permission: "edit",
        createdAt: "2026-09-29T10:00:00.000Z",
        updatedAt: "2026-09-29T10:00:00.000Z",
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null
    };
}

const sending = { threadId: "", draft: true, sending: { at: "2026-09-29T10:01:00.000Z", state: "queued" } };

let dir: string;
let outbox: Outbox;
let store: LocalStore;
let database: LocalDatabase;
let projection: Projection;
let model: ContainerModel;

beforeEach(async () => {
    dir = tempDir("note-pending-edits-");
    const sealer = loadKey(box, undefined, () => {})!;
    outbox = new Outbox(join(dir, "outbox.sqlite"), sealer, log);
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    database = new LocalDatabase(dir, sealer, log);
    await database.open();
    projection = new Projection(database, store, new LocalDocuments(store, log), log);
    projection.layOver(() => outbox.pendingEdits());
    model = new ContainerModel(database);
});

afterEach(async () => {
    outbox.close();
    await database.close();
    store.close();
});

function queue(method: string, path: string, payload: unknown, containerId = draftId) {
    return outbox.add({ method, path, payload, label: method, containerId });
}

describe("what the outbox says is waiting to be done to a container", () => {
    it("is its PATCHes and DELETEs, oldest first — not a create, not a plugin call, not a refusal", () => {
        queue("POST", "/api/containers", { type: "rocketchat-draft" });
        queue("PATCH", `/api/containers/${draftId}`, { config: { a: 1 } });
        queue("POST", "/api/plugins/dev.note.rocketchat/rpc", { action: "send" }, roomId);
        const refused = queue("PATCH", `/api/containers/${draftId}`, { title: "refused" });
        outbox.fail(refused.id, "no");
        queue("DELETE", `/api/containers/${draftId}`, null);

        expect(
            outbox
                .pendingEdits()
                .get(draftId)
                ?.map((edit) => edit.method)
        ).toEqual(["PATCH", "DELETE"]);
        expect(outbox.pendingEdits().has(roomId)).toBe(false);
    });
});

describe("a container with a change waiting to be delivered", () => {
    it("keeps the change over the server's older description of it", () => {
        const edits = new Map([[draftId, [{ method: "PATCH" as const, payload: { config: sending } }]]]);
        expect(withPendingEdits(draft({ threadId: "", draft: true }), edits)?.config).toEqual(sending);
    });

    it("stays gone while its deletion is waiting", () => {
        const edits = new Map([[draftId, [{ method: "DELETE" as const, payload: null }]]]);
        expect(withPendingEdits(draft(null), edits)).toBeUndefined();
    });

    it("keeps this machine's own newest write over an older one still queued", async () => {
        // Made and named offline, then renamed: the naming is still queued when the rename is written.
        queue("PATCH", `/api/containers/${draftId}`, { title: "Before" });
        await projection.apply([{ ...draft(null), title: "After" }], { asserted: true });
        expect((await model.get(draftId))?.title).toBe("After");
    });

    it("is written into the copy as this machine has it, and as the server has it once delivered", async () => {
        const waiting = queue("PATCH", `/api/containers/${draftId}`, { config: sending });

        // The catch-up a reconnection starts, describing the draft from before the change.
        await projection.apply([draft({ threadId: "", draft: true })]);
        expect((await model.get(draftId))?.config).toEqual(sending);

        // Delivered: the server's next word is taken as it is.
        outbox.remove(waiting.id);
        const delivered = { ...sending, sending: { ...sending.sending, messageIds: ["m1"] } };
        await projection.apply([draft(delivered)]);
        expect((await model.get(draftId))?.config).toEqual(delivered);
    });
});
