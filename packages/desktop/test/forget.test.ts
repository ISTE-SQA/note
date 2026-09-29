import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";
import { forgetContainer, forgetUntracedSources } from "../src/store/forget.js";
import { tempDir } from "./harness/tmp.js";

/**
 * Dropping a container from the local copy, against a real store rather than a fake one.
 *
 * The bug this file exists for was not in the *logic* — `forgetContainer` read correctly, and its
 * comment described exactly the right behaviour. It was in what `LocalStore.pathsUnder` meant: "this
 * path and its `?query` variants", which is what a paged children listing is stored as, and not the
 * prefix match the sweep assumed. `?` is a literal in SQL `like`, so `/api/containers/<id>/` matched
 * nothing at all and every swept container kept four rows out of five. Nothing caught it because the
 * caller lived in `main.ts`, which no test can import, and the store's own tests asked the question
 * the store was answering rather than the one the caller was asking.
 *
 * So these go through the real SQLite, and each one names a row that used to survive.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => {
        const value = encrypted.toString("utf8");
        if (!value.startsWith("enc:")) {
            throw new Error("not ours");
        }
        return value.slice(4);
    }
};

let store: LocalStore;
let dir: string;

const body = (text: string) => ({ status: 200, contentType: "application/json", body: Buffer.from(text) });

beforeEach(() => {
    dir = tempDir("note-forget-");
    let held: string | undefined;
    const sealer = loadKey(box, undefined, (value) => (held = value))!;
    expect(held).toBeTruthy();
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
});

afterEach(() => store?.close());

/** Everything one walk stores for one container, at the URLs the walk really uses. */
function copyOf(id: string): string[] {
    return [
        `/api/containers/${id}`,
        `/api/containers/${id}/children`,
        `/api/containers/${id}/children?after=page-2`,
        `/api/containers/${id}/text`,
        `/api/containers/${id}/blobs`,
        `/api/containers/${id}/crdt?kind=content`,
        `/api/containers/${id}/crdt?kind=tree`
    ];
}

describe("forgetting a container", () => {
    it("takes every answer hung off it, not only its row", () => {
        for (const path of copyOf("gone")) {
            store.put(path, body("{}"));
        }
        expect(store.size().rows).toBe(7);

        forgetContainer("gone", store, undefined);

        // Named one at a time rather than by a count, so a failure says which kind survived.
        for (const path of copyOf("gone")) {
            expect({ path, held: store.has(path) }).toEqual({ path, held: false });
        }
        expect(store.size().rows).toBe(0);
    });

    it("takes the blob bodies fetched for it, which are not below its path", () => {
        store.put("/api/containers/pic", body("{}"));
        store.put("/api/blobs/blob-1/content?containerId=pic", body("bytes"));
        store.put("/api/blobs/blob-2/content?containerId=pic", body("bytes"));

        forgetContainer("pic", store, undefined);

        expect(store.size().rows).toBe(0);
    });

    it("leaves the same blob alone where another container still references it", () => {
        // One blob, two containers: the copy keys a body by the container it was fetched for, so
        // there are two rows, and forgetting one of them is refcounting by the only means a cache has.
        store.put("/api/blobs/shared/content?containerId=one", body("bytes"));
        store.put("/api/blobs/shared/content?containerId=two", body("bytes"));

        forgetContainer("one", store, undefined);

        expect(store.has("/api/blobs/shared/content?containerId=one")).toBe(false);
        expect(store.has("/api/blobs/shared/content?containerId=two")).toBe(true);
    });

    it("leaves every other container where it is", () => {
        for (const path of [...copyOf("gone"), ...copyOf("stays")]) {
            store.put(path, body("{}"));
        }
        // A container whose id *begins with* the forgotten one's, which a sloppy prefix would take.
        store.put("/api/containers/gone-too/text", body("{}"));

        forgetContainer("gone", store, undefined);

        for (const path of copyOf("stays")) {
            expect({ path, held: store.has(path) }).toEqual({ path, held: true });
        }
        expect(store.has("/api/containers/gone-too/text")).toBe(true);
    });

    it("tells the index as well as the cache", async () => {
        const told: string[] = [];
        store.put("/api/containers/gone", body("{}"));

        forgetContainer("gone", store, {
            forget: async (id) => void told.push(id)
        });
        await Promise.resolve();

        expect(told).toEqual(["gone"]);
    });

    /**
     * The rejection is swallowed on purpose: the sweep runs over thousands of ids with nobody
     * watching, and one index write that failed must not stop the copy being tidied.
     */
    it("carries on when the index refuses", () => {
        store.put("/api/containers/gone", body("{}"));

        expect(() =>
            forgetContainer("gone", store, { forget: async () => Promise.reject(new Error("no")) })
        ).not.toThrow();
        expect(store.has("/api/containers/gone")).toBe(false);
    });
});

describe("the two path questions the store answers", () => {
    /**
     * `pagesOf` is what `LocalContainers` needs — a listing and its later pages, and *not* the
     * sibling answers beside it, because amending a structural change into `/text` is meaningless.
     * This is the behaviour the sweep inherited by name and needed the opposite of.
     */
    it("pagesOf finds a listing's pages and nothing else", () => {
        for (const path of copyOf("c")) {
            store.put(path, body("{}"));
        }

        expect(store.pagesOf("/api/containers/c/children")).toEqual([
            "/api/containers/c/children",
            "/api/containers/c/children?after=page-2"
        ]);
    });

    it("pathsUnder finds everything below the prefix", () => {
        for (const path of copyOf("c")) {
            store.put(path, body("{}"));
        }

        expect(store.pathsUnder("/api/containers/c/").sort()).toEqual(copyOf("c").slice(1).sort());
    });

    it("pathsUnder stops at the prefix, however the ids sort", () => {
        store.put("/api/containers/c/text", body("{}"));
        store.put("/api/containers/c0/text", body("{}"));
        store.put("/api/containers/cz/text", body("{}"));
        store.put("/api/containers/c-1/text", body("{}"));

        // `/` is 0x2F and `0` is 0x30, so a range that ended at the wrong character would take `c0`.
        expect(store.pathsUnder("/api/containers/c/")).toEqual(["/api/containers/c/text"]);
    });

    it("blobsFor keys by the container, not the blob", () => {
        store.put("/api/blobs/b/content?containerId=one", body("x"));
        store.put("/api/blobs/b/content?containerId=two", body("x"));
        store.put("/api/containers/one/text", body("x"));

        expect(store.blobsFor("one")).toEqual(["/api/blobs/b/content?containerId=one"]);
    });
});

/**
 * A share appearing: a picture that traced to nothing this account could read may trace now, and the
 * origin answers these from the copy while connected (`LocalOrigin`, `blobSource`).
 */
describe("letting go of blob sources after a share appears", () => {
    it("forgets the answers that named nothing, and keeps the ones that named something", () => {
        store.put("/api/blobs/a/source?containerId=one", body(JSON.stringify({ containerId: null })));
        store.put("/api/blobs/b/source?containerId=one", body(JSON.stringify({ containerId: "diagram" })));
        store.put("/api/blobs/a/content?containerId=one", body("bytes"));

        expect(forgetUntracedSources(store)).toBe(1);

        expect(store.get("/api/blobs/a/source?containerId=one")).toBeUndefined();
        expect(store.get("/api/blobs/b/source?containerId=one")).toBeDefined();
        expect(store.get("/api/blobs/a/content?containerId=one")).toBeDefined();
    });
});
