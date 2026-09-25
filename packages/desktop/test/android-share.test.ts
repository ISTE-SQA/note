import { mkdtemp, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { finishShare, listShares, receiveShare, serveShare } from "../src/android/share.js";

/** What another app shared, between the Kotlin side and the shell (`android/share.ts`). */

function response(): ServerResponse & { status?: number; body: () => Promise<string> } {
    const stream = new PassThrough() as unknown as ServerResponse & { status?: number; body: () => Promise<string> };
    const chunks: Buffer[] = [];
    (stream as unknown as PassThrough).on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.writeHead = ((status: number) => {
        stream.status = status;
        return stream;
    }) as ServerResponse["writeHead"];
    stream.body = () =>
        new Promise((resolve) =>
            (stream as unknown as PassThrough).on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
        );
    return stream;
}

describe("shares from the Android share sheet", () => {
    it("refuses a share with nothing in it", () => {
        expect(receiveShare({ id: "empty", files: [] })).toBeUndefined();
        expect(receiveShare({ files: [] })).toBeUndefined();
    });

    it("lists the files as URLs on the origin, never as paths", async () => {
        const folder = await mkdtemp(join(tmpdir(), "share-"));
        const path = join(folder, "0-note.txt");
        await writeFile(path, "hello");
        receiveShare({ id: "one", text: "look", files: [{ path, name: "note.txt", type: "text/plain", size: 5 }] });
        const listed = listShares().find((share) => (share as { id: string }).id === "one");
        expect(listed).toEqual({
            id: "one",
            text: "look",
            files: [{ name: "note.txt", type: "text/plain", size: 5, url: "/__native/share/one/0" }]
        });
        expect(JSON.stringify(listed)).not.toContain(folder);

        const served = response();
        expect(await serveShare("/__native/share/one/0", served)).toBe(true);
        expect(served.status).toBe(200);
        expect(await served.body()).toBe("hello");

        const missing = response();
        expect(await serveShare("/__native/share/one/1", missing)).toBe(true);
        expect(missing.status).toBe(404);
        expect(await serveShare("/__native/elsewhere", response())).toBe(false);

        await finishShare("one");
        expect(listShares().some((share) => (share as { id: string }).id === "one")).toBe(false);
        expect(existsSync(folder)).toBe(false);
    });
});
