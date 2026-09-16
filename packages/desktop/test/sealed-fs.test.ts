import { randomBytes } from "node:crypto";
import {
    closeSync,
    mkdtempSync,
    openSync,
    readFileSync,
    readdirSync,
    readSync,
    rmSync,
    statSync,
    writeSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { Sealer } from "../src/store/crypto.js";
import { SealedFilesystem, sealedHeaderBytes, sealedSlotBytes } from "../src/store/sealed-fs.js";

/**
 * The filesystem the local database sits on (ADR 0182).
 *
 * Two of the things that can go wrong here are **silent** — nothing throws, every read returns the
 * right bytes, and the copy is simply not protected — so they get a test each and those two are the
 * point of this file:
 *
 * - **Nonce reuse.** A block resealed with the nonce it had before leaks the XOR of the two
 *   plaintexts and GCM's authentication subkey. {@link sameBlockTwice} writes one block twice and
 *   demands the bytes on disk differ.
 * - **A gap in what is sealed.** A file this filesystem does not route through the cipher — or a
 *   Postgres directory nobody thought about — is user content lying in the open. The last test writes
 *   a distinctive string through a real Postgres and greps every byte of the datadir for it.
 *
 * Everything else here is arithmetic, and arithmetic fails loudly: a block opened at the wrong offset
 * fails its tag, and Postgres's own page checksums (`data_checksums` is on in PGlite) catch anything
 * that gets past that.
 */

let dir: string;
let fs: SealedFilesystem;
let sealer: Sealer;
const key = randomBytes(32);

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "note-sealedfs-"));
    sealer = new Sealer(key);
    fs = new SealedFilesystem(join(dir, "data"), sealer);
});

afterEach(async () => {
    await fs.closeFs();
    rmSync(dir, { recursive: true, force: true });
});

/** Everything under the datadir, as one buffer, for the tests that look at what is actually stored. */
function everyByte(root = join(dir, "data")): Buffer {
    const parts: Buffer[] = [];
    const walk = (at: string): void => {
        for (const entry of readdirSync(at)) {
            const path = join(at, entry);
            if (statSync(path).isDirectory()) {
                walk(path);
            } else {
                parts.push(Buffer.from(entry, "utf8"), readFileSync(path));
            }
        }
    };
    walk(root);
    return Buffer.concat(parts);
}

function write(path: string, bytes: Buffer, at: number): void {
    const fd = fs.open(path);
    try {
        fs.write(fd, bytes, 0, bytes.length, at);
    } finally {
        fs.close(fd);
    }
}

function read(path: string, length: number, at: number): Buffer {
    const fd = fs.open(path);
    try {
        const into = Buffer.alloc(length);
        const got = fs.read(fd, into, 0, length, at);
        return into.subarray(0, got);
    } finally {
        fs.close(fd);
    }
}

describe("a file that is sealed a block at a time", () => {
    it("reads back what was written, across block boundaries", () => {
        fs.writeFile("/thing", "");
        const bytes = randomBytes(20_000);
        write("/thing", bytes, 0);
        expect(read("/thing", 20_000, 0)).toEqual(bytes);
        expect(fs.lstat("/thing").size).toBe(20_000);
        // And in pieces that straddle the 8192 boundary in both directions.
        expect(read("/thing", 100, 8_150)).toEqual(bytes.subarray(8_150, 8_250));
        expect(read("/thing", 8_192, 4_096)).toEqual(bytes.subarray(4_096, 12_288));
    });

    /**
     * The one that says the offset arithmetic is right, rather than right for the cases somebody
     * thought of: a model of the same file in memory, and a few hundred random operations against
     * both.
     */
    it("agrees with a plain buffer over random writes, reads and truncations", () => {
        fs.writeFile("/fuzz", "");
        let model = Buffer.alloc(0);
        const grow = (to: number): void => {
            if (to > model.length) {
                const next = Buffer.alloc(to);
                model.copy(next, 0);
                model = next;
            } else {
                model = model.subarray(0, to);
            }
        };
        for (let round = 0; round < 300; round += 1) {
            const at = Math.floor(Math.random() * 30_000);
            const length = 1 + Math.floor(Math.random() * 9_000);
            if (round % 11 === 10) {
                const to = Math.floor(Math.random() * Math.max(1, model.length));
                fs.truncate("/fuzz", to);
                grow(to);
                continue;
            }
            const bytes = randomBytes(length);
            write("/fuzz", bytes, at);
            grow(Math.max(model.length, at + length));
            bytes.copy(model, at);
        }
        expect(read("/fuzz", model.length, 0)).toEqual(model);
        expect(fs.lstat("/fuzz").size).toBe(model.length);
    });

    it("reads a hole as zeros", () => {
        fs.writeFile("/holey", "");
        // Written a long way past the start, exactly as Postgres extends a segment.
        write("/holey", Buffer.from("end"), 20_000);
        expect(read("/holey", 20_000, 0)).toEqual(Buffer.alloc(20_000));
        expect(read("/holey", 3, 20_000).toString()).toBe("end");
    });

    it("survives a rename, because a block is sealed against the file and not its name", () => {
        fs.writeFile("/before", "");
        const bytes = randomBytes(9_000);
        write("/before", bytes, 0);
        fs.rename("/before", "/after");
        expect(read("/after", 9_000, 0)).toEqual(bytes);
    });

    it("gives a shorter file after a truncation, and the right last block", () => {
        fs.writeFile("/cut", "");
        write("/cut", randomBytes(20_000), 0);
        const before = read("/cut", 20_000, 0);
        fs.truncate("/cut", 10_000);
        expect(fs.lstat("/cut").size).toBe(10_000);
        expect(read("/cut", 20_000, 0)).toEqual(before.subarray(0, 10_000));
    });
});

describe("what a copy of the disk gives away", () => {
    /**
     * **The nonce test.** Write one block, write it again with identical plaintext, and the stored
     * bytes must differ — because a fresh nonce was drawn. Written as a comparison of the file rather
     * than an inspection of the implementation, so it goes on being true however the block is laid
     * out.
     */
    it("stores different bytes when the same block is written twice", () => {
        fs.writeFile("/same", "");
        const page = randomBytes(8_192);
        write("/same", page, 0);
        const first = readFileSync(join(dir, "data", "same"));
        write("/same", page, 0);
        const second = readFileSync(join(dir, "data", "same"));
        expect(second.length).toBe(first.length);
        expect(second.equals(first)).toBe(false);
        // And it still reads back as what was written, which is the half a nonce bug leaves intact.
        expect(read("/same", 8_192, 0)).toEqual(page);
    });

    it("keeps no plaintext of what was written", () => {
        fs.writeFile("/secret", "");
        const secret = "zibbleprobe-mandelquorp-veskibrandle";
        write("/secret", Buffer.from(secret.repeat(50)), 0);
        expect(everyByte().includes(Buffer.from(secret, "utf8"))).toBe(false);
    });

    it("refuses a block that has been moved to another place in the file", () => {
        fs.writeFile("/moved", "");
        write("/moved", randomBytes(30_000), 0);
        // Block three's slot, copied over block one's: sealed by the right key, in the wrong place.
        const path = join(dir, "data", "moved");
        const handle = openSync(path, "r+");
        const slot = Buffer.alloc(sealedSlotBytes);
        readSync(handle, slot, 0, sealedSlotBytes, sealedHeaderBytes + 3 * sealedSlotBytes);
        writeSync(handle, slot, 0, sealedSlotBytes, sealedHeaderBytes + 1 * sealedSlotBytes);
        closeSync(handle);
        expect(() => read("/moved", 30_000, 0)).toThrow();
    });

    it("refuses a file written under another key", () => {
        fs.writeFile("/mine", "");
        write("/mine", randomBytes(9_000), 0);
        const stranger = new SealedFilesystem(join(dir, "data"), new Sealer(randomBytes(32)));
        expect(() => stranger.open("/mine")).toThrow();
    });
});

/**
 * The end of the argument: a real Postgres, on this filesystem, through a restart.
 *
 * Everything above tests the filesystem against its own idea of what Postgres does. This one lets
 * Postgres do it — `initdb`, a table, an index, a checkpoint, a shutdown and a fresh process reading
 * the same directory — and then greps the whole datadir for the text that went in.
 */
describe("a real database on it", () => {
    it("keeps a database that reopens, and writes none of its rows in the clear", async () => {
        const root = join(dir, "pg");
        const nonsense = "zibbledoc-frotchmandel-quorpveski";
        const first = new PGlite({ fs: new SealedFilesystem(root, new Sealer(key)) });
        await first.waitReady;
        await first.exec(`
            create table note (id int primary key, body text);
            create index note_body_idx on note (body);
        `);
        for (let i = 0; i < 200; i += 1) {
            await first.query("insert into note (id, body) values ($1, $2)", [i, `${nonsense} ${i}`]);
        }
        expect((await first.query<{ n: number }>("select count(*)::int as n from note")).rows[0]!.n).toBe(200);
        await first.close();

        // Nothing of the rows is readable on disk — the test the whole file exists for.
        expect(everyByte(root).includes(Buffer.from(nonsense, "utf8"))).toBe(false);

        // And a second process opens the same directory and finds them.
        const again = new PGlite({ fs: new SealedFilesystem(root, new Sealer(key)) });
        await again.waitReady;
        const rows = await again.query<{ body: string }>("select body from note where id = 7");
        expect(rows.rows[0]!.body).toBe(`${nonsense} 7`);
        expect((await again.query<{ n: number }>("select count(*)::int as n from note")).rows[0]!.n).toBe(200);
        await again.close();
    }, 120_000);
});
