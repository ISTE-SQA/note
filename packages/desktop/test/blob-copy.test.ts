import { url } from "@note/protocol";
import type { Blob } from "@note/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { BlobCopy } from "../src/store/blob-copy.js";
import type { Logger } from "../src/logger.js";

/**
 * The receiving end of the file push (ADR 0103).
 *
 * What is being tested is the arithmetic of a queue and the rule that nothing partial is ever
 * written, because those are what decide whether the copy is *complete* — and "complete" is exactly
 * what it wrongly claimed to be when the files came down a separate ladder from the rows.
 */
const log = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} } as unknown as Logger;

const container = "019f0000-0000-7000-8000-0000000000aa";
const other = "019f0000-0000-7000-8000-0000000000bb";

function blob(id: string, size = 12): Blob {
    return {
        id,
        sha256: "a".repeat(64),
        size,
        contentType: "image/png",
        status: "ready",
        safety: "safe",
        extractionStatus: "ready",
        createdAt: "2026-09-08T10:00:00.000Z"
    };
}

const one = blob("019f0000-0000-7000-8000-000000000001");
const two = blob("019f0000-0000-7000-8000-000000000002");

let kept: { path: string; contentType: string; body: Buffer; encoding?: string | undefined }[];
let asked: { blobId: string; containerId: string }[][];
let holds: Set<string>;
let answerAsk: boolean;
let wanted: boolean;
let onDisk: { containerId: string; blobId: string }[];

function copy(): BlobCopy {
    return new BlobCopy({
        wanted: () => wanted,
        holds: (paths) => new Set(paths.filter((path) => holds.has(path))),
        listed: async (after, limit) => {
            const sorted = [...onDisk].sort((left, right) =>
                `${left.containerId}${left.blobId}`.localeCompare(`${right.containerId}${right.blobId}`)
            );
            const from = after
                ? sorted.findIndex((row) => row.containerId === after.containerId && row.blobId === after.blobId) + 1
                : 0;
            return sorted.slice(from, from + limit);
        },
        keep: (path, contentType, body, encoding) => kept.push({ path, contentType, body, encoding }),
        ask: (items) => {
            if (!answerAsk) {
                return false;
            }
            asked.push([...items]);
            return true;
        },
        log
    });
}

const contentPath = (blobId: string, containerId = container) => url("blobContent", { id: blobId }, { containerId });

beforeEach(() => {
    kept = [];
    asked = [];
    holds = new Set();
    answerAsk = true;
    wanted = true;
    onDisk = [];
});

describe("the files a copy is told about", () => {
    it("writes the listing under the URL the shell asks at, whether or not anything is missing", () => {
        holds.add(contentPath(one.id));
        const files = copy();
        files.listings([{ containerId: container, blobs: [one] }]);

        // The listing is not a means to an end: the shell fetches it to draw an attachment card, and
        // the projection reads it to record which container each blob belongs to — which is what
        // answers `blob` with no server.
        const listing = kept.find((row) => row.path === url("containerBlobs", { id: container }));
        expect(listing).toBeDefined();
        expect(JSON.parse(listing!.body.toString())).toEqual([one]);
        // Held already, so nothing was asked for.
        expect(asked).toEqual([]);
    });

    it("asks only for what this machine has not got", () => {
        holds.add(contentPath(one.id));
        const files = copy();
        files.listings([{ containerId: container, blobs: [one, two] }]);

        expect(asked).toEqual([[{ blobId: two.id, containerId: container }]]);
    });

    it("asks once for a blob two containers reference, and once per container it is reached through", () => {
        /*
         * A blob is content-addressed and shared, which is the whole reason the bytes are asked for
         * rather than pushed. But the copy is keyed by the URL the shell asks at, and that URL names
         * the container — so the same object genuinely is two rows here, and asking for it twice is
         * correct where asking for it twice *under one container* would not be.
         */
        const files = copy();
        files.listings([
            { containerId: container, blobs: [one] },
            { containerId: other, blobs: [one] }
        ]);
        files.listings([{ containerId: container, blobs: [one] }]);

        expect(asked.flat()).toEqual([
            { blobId: one.id, containerId: container },
            { blobId: one.id, containerId: other }
        ]);
    });

    it("writes nothing until the last piece arrives, and then writes the whole file", () => {
        const files = copy();
        files.listings([{ containerId: container, blobs: [one] }]);

        files.piece(
            { blobId: one.id, containerId: container, contentType: "image/png", last: false },
            Buffer.from("he")
        );
        expect(kept.filter((row) => row.path === contentPath(one.id))).toEqual([]);

        files.piece(
            { blobId: one.id, containerId: container, contentType: "image/png", last: true },
            Buffer.from("llo")
        );
        const written = kept.find((row) => row.path === contentPath(one.id));
        expect(written?.body.toString()).toBe("hello");
        // The type the platform would have served, carried on the frame rather than guessed from the
        // listing: `openContent` answers `application/octet-stream` for anything a browser must not
        // render, and the copy has to answer the same.
        expect(written?.contentType).toBe("image/png");
        expect(files.progress()).toEqual({ copied: 1, bytes: 5, waiting: 0 });
    });

    it("keeps a file in the form the server sent it, so a compressed one is not compressed again", () => {
        const files = copy();
        files.listings([{ containerId: container, blobs: [one] }]);
        files.piece(
            { blobId: one.id, containerId: container, contentType: "text/plain", last: false, encoding: "zstd" },
            Buffer.from("fra")
        );
        files.piece(
            { blobId: one.id, containerId: container, contentType: "text/plain", last: true, encoding: "zstd" },
            Buffer.from("me")
        );
        expect(kept.find((row) => row.path === contentPath(one.id))).toMatchObject({ encoding: "zstd" });
    });

    it("keeps an empty file, because a file of nothing is still a file", () => {
        const files = copy();
        files.listings([{ containerId: container, blobs: [blob(one.id, 0)] }]);
        files.piece(
            { blobId: one.id, containerId: container, contentType: "text/plain", last: true },
            new Uint8Array()
        );
        expect(kept.find((row) => row.path === contentPath(one.id))?.body.length).toBe(0);
    });

    it("drops what half arrived when the connection goes, and asks for it again", () => {
        const files = copy();
        files.listings([{ containerId: container, blobs: [one] }]);
        files.piece(
            { blobId: one.id, containerId: container, contentType: "image/png", last: false },
            Buffer.from("he")
        );

        files.reset();
        // Nothing partial was ever written, so there is nothing to undo — and the slot is free.
        expect(kept.filter((row) => row.path === contentPath(one.id))).toEqual([]);
        expect(files.progress().waiting).toBe(1);

        // Bytes from the dead connection arriving late are not adopted into the new attempt.
        files.piece(
            { blobId: one.id, containerId: container, contentType: "image/png", last: true },
            Buffer.from("llo")
        );
        expect(kept.filter((row) => row.path === contentPath(one.id))).toEqual([]);
    });

    it("frees the slot when the server says the bytes are not coming", () => {
        // Eight at a time is the pipeline's depth. A refusal that did not free its slot would shrink
        // that depth by one for the life of the connection, and eight refusals would stop the copy
        // dead with nothing anywhere saying why.
        const files = copy();
        const many = Array.from({ length: 10 }, (_, index) =>
            blob(`019f0000-0000-7000-8000-00000000${(index + 10).toString().padStart(4, "0")}`)
        );
        files.listings([{ containerId: container, blobs: many }]);
        expect(asked.flat()).toHaveLength(8);

        files.missing(many[0]!.id, container);
        expect(asked.flat()).toHaveLength(9);
    });

    it("puts back what it could not ask for, so the next connection asks again", () => {
        answerAsk = false;
        const files = copy();
        files.listings([{ containerId: container, blobs: [one, two] }]);
        expect(files.progress().waiting).toBe(2);

        answerAsk = true;
        files.listings([{ containerId: container, blobs: [one, two] }]);
        // In the order they were first wanted, and not duplicated by the second listing.
        expect(asked.flat()).toEqual([
            { blobId: one.id, containerId: container },
            { blobId: two.id, containerId: container }
        ]);
    });

    it("works out what an earlier connection never finished, from the listings on disk", async () => {
        /*
         * **The queue does not survive the process, and the server will not mention it again.** The
         * read path is asked for once per connection and answers with what has *changed*, so a
         * container that was copied yesterday is not re-listed today — and a file that never arrived
         * would go unmentioned for ever. What is on disk is the listing; what is not is the file; the
         * difference is the work.
         */
        onDisk = [
            { containerId: container, blobId: one.id },
            { containerId: container, blobId: two.id }
        ];
        holds.add(contentPath(one.id));

        const files = copy();
        await files.sweep();

        expect(asked.flat()).toEqual([{ blobId: two.id, containerId: container }]);
    });

    it("sweeps nothing when this machine does not keep everything", async () => {
        onDisk = [{ containerId: container, blobId: one.id }];
        wanted = false;
        const files = copy();
        await files.sweep();
        expect(asked).toEqual([]);
    });

    it("does not ask twice for a file this connection's listings already queued", async () => {
        onDisk = [{ containerId: container, blobId: one.id }];
        const files = copy();
        files.listings([{ containerId: container, blobs: [one] }]);
        await files.sweep();
        expect(asked.flat()).toEqual([{ blobId: one.id, containerId: container }]);
    });

    it("takes nothing at all unless this machine keeps everything", () => {
        /*
         * "Nothing" has nowhere to put a file. "What you have opened" is a *bounded* copy that drops
         * the oldest when it fills, so pushing every file on the instance into it would evict the
         * things somebody actually looked at in favour of things nobody has — the opposite of what
         * that setting says.
         */
        wanted = false;
        const files = copy();
        files.listings([{ containerId: container, blobs: [one] }]);
        expect(asked).toEqual([]);
        expect(kept).toEqual([]);
    });

    it("leaves a file too big for the copy on the server", () => {
        // The local store declines to keep a response above 64 MiB, so accepting one here would be
        // minutes of socket time spent assembling something that is then dropped.
        const files = copy();
        files.listings([{ containerId: container, blobs: [blob(one.id, 200 * 1024 * 1024)] }]);
        expect(asked).toEqual([]);
    });
});

/**
 * Turning the copy off and on again (ADR 0041's setting, ADR 0103's queue).
 *
 * "Nothing" runs `LocalStore.clear()`, which drops every response **and every `meta` row** — so both
 * watermarks go with the contents, and switching back to "Everything" calls `gateway.askAgain()`,
 * which asks from `since: 0` and is answered with every listing again. The question this asks of
 * *this* class is the one it is responsible for: given those listings a second time, against a copy
 * that no longer holds the bytes, does it ask for them again — or does it remember having asked?
 *
 * It has to be told twice, because `queued` is emptied when a batch is sent and the class has no
 * other memory of what it has fetched. The only thing standing between a re-announced listing and a
 * re-download is `has()`, which reads the store — and the store is empty.
 */
describe("the copy is turned off and then on again", () => {
    it("asks for the files again once the copy no longer holds them", () => {
        const blobs = copy();

        // A full copy: both files arrive and are held.
        blobs.listings([{ containerId: container, blobs: [one, two] }]);
        expect(asked.flat()).toHaveLength(2);
        for (const it of [one, two]) {
            blobs.piece(
                { blobId: it.id, containerId: container, contentType: "image/png", last: true },
                new Uint8Array([1])
            );
            holds.add(contentPath(it.id));
        }
        expect(blobs.progress()).toMatchObject({ copied: 2, waiting: 0 });

        // "Nothing": the store is cleared, so nothing is held any more.
        wanted = false;
        blobs.listings([{ containerId: container, blobs: [one, two] }]);
        expect(asked.flat()).toHaveLength(2); // nothing asked for while the setting says no
        holds.clear();
        kept.length = 0;

        // "Everything" again, and the push re-announces from `since: 0`.
        wanted = true;
        asked.length = 0;
        blobs.listings([{ containerId: container, blobs: [one, two] }]);

        expect(
            asked
                .flat()
                .map((item) => item.blobId)
                .sort()
        ).toEqual([one.id, two.id].sort());
        expect(blobs.progress().waiting).toBe(2);
    });

    /** And the listing itself is written again, so the attachment cards have something to read. */
    it("writes the listing again on the way back", () => {
        const blobs = copy();
        wanted = false;
        blobs.listings([{ containerId: container, blobs: [one] }]);
        expect(kept).toHaveLength(0);

        wanted = true;
        blobs.listings([{ containerId: container, blobs: [one] }]);
        expect(kept.map((k) => k.path)).toContain(url("containerBlobs", { id: container }));
    });
});
