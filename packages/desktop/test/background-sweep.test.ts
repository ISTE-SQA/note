import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Host } from "../src/core.js";
import { startBackground } from "../src/core/background.js";
import { app, copy } from "../src/core/state.js";
import { createLogger } from "../src/logger.js";
import type { LocalOrigin } from "../src/origin.js";
import { Session } from "../src/session.js";
import { loadKey } from "../src/store/crypto.js";
import type { ContainerModel } from "../src/store/model.js";
import type { PermissionRefresh } from "../src/store/permission-refresh.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments } from "../src/sync/documents.js";
import { tempDir } from "./harness/tmp.js";

/**
 * The access sweep as the copy wires it, in "Nothing" (M10, the 14 December review).
 *
 * "Nothing" keeps no answers, but the push still fills the rows and the search index the window reads
 * while connected (ADR 0135). It was the one mode the sweep skipped, so a share withdrawn while the
 * machine was away stayed readable there — in the mode whose settings line said nothing stays.
 */
const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

let store: LocalStore | undefined;

afterEach(() => {
    clearInterval(copy.backfilling);
    clearInterval(copy.copyingPlugins);
    copy.accessSweep?.stop();
    Object.assign(copy, {
        backfill: undefined,
        accessSweep: undefined,
        pluginAssets: undefined,
        resumeBackground: undefined,
        backfilling: undefined,
        copyingPlugins: undefined,
        copyAccount: undefined,
        model: undefined
    });
    store?.close();
    store = undefined;
});

describe("a copy kept in Nothing", () => {
    it("is swept on a welcome like every other mode", async () => {
        const dir = tempDir("note-background-sweep-");
        app.log = log;
        app.host = { isPackaged: true } as Host;
        const session = new Session(join(dir, "session.json"), box, log);
        session.setPolicy({ mode: "nothing" });
        const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
        store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
        const origin = { peek: async () => undefined } as unknown as LocalOrigin;
        const verify = vi.fn(async (_ids: readonly string[]) => true);
        copy.copyAccount = { id: "me", email: "me@note.local" };
        copy.model = {
            notOwnedBy: async () => ["shared-with-me"],
            ownedBy: async () => []
        } as unknown as ContainerModel;

        startBackground(session, store, new LocalDocuments(store, log), origin, {
            verify
        } as unknown as PermissionRefresh);
        await copy.accessSweep!.connected();

        expect(verify).toHaveBeenCalledWith(["shared-with-me"]);
    });
});
