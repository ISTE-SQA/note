import { join } from "node:path";
import { LoroDoc } from "loro-crdt";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { Session } from "../src/session.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";
import { LocalDocuments, residentDocuments } from "../src/sync/documents.js";
import { tempDir } from "./harness/tmp.js";

/**
 * How many documents this peer keeps in memory (ADR 0183).
 *
 * `LocalDocuments` was a cache that never dropped anything, so it held every document the process had
 * ever touched — and the first copy touches all of them. What is under test here is not that the
 * cache is small, which is one line, but that dropping a document **loses nothing**: the text, the
 * updates no snapshot has folded in yet, and the mark that says the server has not seen them all have
 * to come back on the next read. Each of those is a way to make the app quietly forget an edit.
 */

const log = createLogger({ level: "error", console: false });
const box = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8").replace(/^enc:/, "")
};

let dir: string;
let store: LocalStore;
let documents: LocalDocuments;

beforeEach(() => {
    dir = tempDir("note-resident-");
    const session = new Session(join(dir, "session.json"), box, log);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    documents = new LocalDocuments(store, log);
});

afterEach(() => {
    store?.close();
});

/** A container id that is a valid uuid and depends only on `n`, so tests can name the same one twice. */
const idOf = (n: number): string => `01a00000-0000-7000-8000-${String(n).padStart(12, "0")}`;

/** The bytes a document of this text would arrive as, the way the copy receives one. */
function snapshotOf(text: string): Uint8Array {
    const doc = new LoroDoc();
    const content = doc.getText("content");
    content.insert(0, text);
    // Freed here for the same reason the code under test frees its own: a text handle pins the whole
    // document, so a fixture that leaks one measures its own leak in the test below.
    content.free();
    doc.commit();
    const bytes = doc.export({ mode: "snapshot" });
    doc.free();
    return bytes;
}

/** An update against an existing document, which is what typing into it produces. */
function updateOf(base: Uint8Array, addition: string): Uint8Array {
    const doc = new LoroDoc();
    doc.import(base);
    const from = doc.oplogVersion();
    const content = doc.getText("content");
    content.insert(0, addition);
    content.free();
    doc.commit();
    const bytes = doc.export({ mode: "update", from });
    from.free();
    doc.free();
    return bytes;
}

const textOf = (containerId: string): string => documents.text(containerId);

/** Touches `count` documents nobody cares about, which is what a first copy does to the cache. */
function touchMany(count: number, from = 1000): void {
    for (let i = 0; i < count; i += 1) {
        documents.apply(idOf(from + i), "content", snapshotOf(`filler ${i}`));
    }
}

describe("the documents this peer keeps in memory", () => {
    it("stays bounded however many are touched", () => {
        touchMany(residentDocuments * 4);
        expect(documents.resident()).toBeLessThanOrEqual(residentDocuments);
        // And it is a cache rather than an off switch: what was just touched is still there.
        expect(documents.resident()).toBeGreaterThan(residentDocuments / 2);
    });

    it("gives back the text of a document it has dropped", () => {
        const id = idOf(1);
        documents.apply(id, "content", snapshotOf("zibbleprobe frotchmandel"));
        touchMany(residentDocuments * 2);
        expect(textOf(id)).toBe("zibbleprobe frotchmandel");
    });

    /**
     * The one that matters. An update is folded in and logged, but its snapshot is not written for
     * another twenty-five updates or five seconds — so a document dropped in that window has work
     * that exists only in memory and in the log. Dropping it must write it down, or replay it.
     */
    it("keeps work that no snapshot has folded in yet", () => {
        const id = idOf(2);
        const base = snapshotOf("first");
        documents.apply(id, "content", base);
        documents.applyLocal(id, "content", updateOf(base, "typed-offline "));
        expect(textOf(id)).toBe("typed-offline first");

        // Far below `snapshotAfterUpdates`, and no timer has run: this is the exposed window.
        touchMany(residentDocuments * 2);

        // Asked of a fresh peer over the same store, which is what the next launch is — and never of
        // the one that dropped it, because reading it back there puts it in memory again and then
        // every assertion passes for the wrong reason. `has` is the discriminating one: it answers
        // from the stored snapshot, and the projection and the backup both skip a container it says
        // no to, however much of that container is sitting in the log.
        const next = new LocalDocuments(store, log);
        expect(next.has(id, "content")).toBe(true);
        expect(next.open(id, "content").getText("content").toString()).toBe("typed-offline first");
    });

    /**
     * The mark is what makes an offline edit findable after a relaunch. It lives in the store's meta
     * rather than in the entry, so dropping the entry must not drop the claim.
     */
    it("still reports a dropped document as holding unsent work", () => {
        const id = idOf(3);
        const base = snapshotOf("start");
        documents.apply(id, "content", base);
        documents.applyLocal(id, "content", updateOf(base, "mine "));
        touchMany(residentDocuments * 2);
        expect(documents.unsent()).toContainEqual({ containerId: id, kind: "content" });
    });

    it("drops the coldest and keeps the one that is being used", () => {
        const warm = idOf(4);
        const cold = idOf(5);
        documents.apply(cold, "content", snapshotOf("cold"));
        documents.apply(warm, "content", snapshotOf("warm"));

        // Residency is not observable directly, so it is asked of the store: a document still in
        // memory is read without going to disk for it.
        const reads: string[] = [];
        const real = store.get.bind(store);
        store.get = (path: string) => {
            reads.push(path);
            return real(path);
        };

        // A cache full of other work, with the warm one read all the way through and the cold one
        // left alone. What is counted is the reads **during** the loop, not the state after it: a
        // document that was dropped and read back is resident again by the time the loop ends, so a
        // cache evicting by age of insertion rather than of use passes the other way of writing this
        // while re-importing that document two hundred and fifty-six times.
        for (let i = 0; i < residentDocuments; i += 1) {
            documents.apply(idOf(2000 + i), "content", snapshotOf(`other ${i}`));
            expect(textOf(warm)).toBe("warm");
        }
        expect(reads.filter((path) => path.includes(warm))).toEqual([]);
        expect(textOf(cold)).toBe("cold");
        expect(reads.some((path) => path.includes(cold))).toBe(true);
    });

    /**
     * A document whose snapshot will not write has updates that exist only in its log, and `has`
     * answers from the snapshot — so dropping it would show the projection an empty container. It
     * stays resident instead, over the cap, until a later pass can write it.
     */
    it("keeps a document whose snapshot cannot be written", () => {
        const stuck = idOf(6);
        const base = snapshotOf("kept");
        documents.apply(stuck, "content", base);
        const real = store.put.bind(store);
        store.put = (path: string, response: { status: number; contentType: string; body: Buffer }) => {
            if (path === `crdt:content:${stuck}`) {
                throw new Error("the disk is having a day");
            }
            real(path, response);
        };
        documents.applyLocal(stuck, "content", updateOf(base, "unwritable "));

        touchMany(residentDocuments * 2);

        // The spy goes on before the first read back, not after: reading it back is what would put
        // it in memory again, and the question is whether it ever left.
        const reads: string[] = [];
        const realGet = store.get.bind(store);
        store.get = (path: string) => {
            reads.push(path);
            return realGet(path);
        };
        expect(textOf(stuck)).toBe("unwritable kept");
        expect(reads).toEqual([]);
    });

    /**
     * The lifetime rule `open` documents, tested rather than asserted in a comment: a Loro document
     * is a WebAssembly object and eviction frees it, so a caller that holds one across another call
     * into this class is holding something that may be gone. It fails loudly, which is the point.
     */
    it("frees the document it drops", () => {
        const id = idOf(7);
        documents.apply(id, "content", snapshotOf("held too long"));
        const held = documents.open(id, "content");
        touchMany(residentDocuments * 2);
        expect(() => held.getText("content").toString()).toThrow();
    });
});

/**
 * The claim the whole change exists for, which nothing above can make: **what this process holds
 * does not grow with the number of documents touched.**
 *
 * Measured as `external` rather than `rss`. A Loro document lives outside V8's heap, and so does
 * every handle into one, which is exactly what `external` counts — while `rss` in a test worker is
 * mostly JavaScript garbage nobody has collected yet: the same four thousand documents move
 * `external` by 7 MB and `rss` by 135 MB, and only the first number is about this code. A bounded
 * cache alone does not pass this, because a text handle left to the collector pins the document it
 * came from: the documents are dropped, freed, and still there. Both halves have to be right.
 */
describe("what a copy of many documents costs", () => {
    it("does not grow with the number of documents touched", () => {
        const peer = new LocalDocuments(store, log);
        const words = "zibbleprobe frotchmandel quorpveski brandletock ".repeat(40);
        const outside = (): number => process.memoryUsage().external / 1048576;

        // A first pass to pay for whatever a process pays for once — the WASM module, the store's
        // prepared statements, the cache filling to its cap.
        for (let i = 0; i < 500; i += 1) {
            peer.apply(idOf(5000 + i), "content", snapshotOf(words));
            peer.text(idOf(5000 + i));
        }
        const settled = outside();

        // Then four thousand more, read the way the projection reads them.
        for (let i = 0; i < 4000; i += 1) {
            const id = idOf(6000 + i);
            peer.apply(id, "content", snapshotOf(words));
            if (peer.text(id) !== words) {
                throw new Error("a document read back as something else");
            }
        }

        // Held, these documents are about 30 KB each — 120 MB, every megabyte of it permanent. The
        // bound is wide because what separates the two states is a factor of ten, not a few per cent.
        expect(peer.resident()).toBeLessThanOrEqual(residentDocuments);
        expect(outside() - settled).toBeLessThan(40);
    }, 120_000);
});
