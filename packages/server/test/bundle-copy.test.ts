import type { PluginManifest } from "@note/protocol";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { Logger } from "../src/logger.js";
import { PluginBundleCopy, type BundleSource, type BundleStore } from "../src/plugins/bundle-copy.js";
import type { FetchedResource } from "../src/plugins/http.js";

/** An in-memory object store with the five calls the copy makes. */
function memoryStore(): BundleStore & { objects: Map<string, { body: Uint8Array; contentType: string }> } {
    const objects = new Map<string, { body: Uint8Array; contentType: string }>();
    return {
        objects,
        async head(key) {
            const object = objects.get(key);
            return object && { size: object.body.length, contentType: object.contentType };
        },
        async read(key) {
            const object = objects.get(key);
            if (!object) {
                throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
            }
            return { body: Readable.from([object.body]), contentType: object.contentType };
        },
        async put(key, body, contentType) {
            objects.set(key, { body, contentType });
        },
        async delete(key) {
            objects.delete(key);
        },
        async list(prefix) {
            return [...objects.keys()].filter((key) => key.startsWith(prefix));
        }
    };
}

/** An origin serving `files`, counting what it was asked for. */
function origin(files: Record<string, { type: string; body: string }>): BundleSource & { asked: string[] } {
    const asked: string[] = [];
    return {
        asked,
        async fetchFromOrigin(url): Promise<FetchedResource> {
            const path = new URL(url).pathname;
            asked.push(path);
            const file = files[path];
            return file
                ? { status: 200, contentType: file.type, body: new TextEncoder().encode(file.body) }
                : { status: 404, contentType: "text/html", body: new Uint8Array() };
        }
    };
}

function recordingLog(): Logger & { warnings: number } {
    const log = { warnings: 0, debug() {}, info() {}, error() {} } as unknown as Logger & { warnings: number };
    (log as unknown as { warn: () => void }).warn = () => {
        log.warnings += 1;
    };
    return log;
}

const manifest = {
    id: "dev.note.x",
    frontend: {
        entry: "/assets/index-BQIjMPTe.js",
        css: ["/assets/index-Cx8Yq2Lm.css"],
        assets: ["/assets/*"],
        files: ["/assets/index-BQIjMPTe.js", "/assets/chunk-CqavDDau.js", "/assets/fonts/Assistant-Bold.woff2"]
    }
} as unknown as PluginManifest;

const files = {
    "/assets/index-BQIjMPTe.js": { type: "text/javascript", body: "entry" },
    "/assets/index-Cx8Yq2Lm.css": { type: "text/css", body: "css" },
    "/assets/chunk-CqavDDau.js": { type: "text/javascript", body: "chunk" },
    "/assets/fonts/Assistant-Bold.woff2": { type: "font/woff2", body: "font" }
};

describe("the bundle copy", () => {
    it("copies every file a manifest names, once per version", async () => {
        const store = memoryStore();
        const source = origin(files);
        const copy = new PluginBundleCopy(store, source, recordingLog());

        await copy.keep("dev.note.x", "http://origin", manifest, "v1");
        expect([...store.objects.keys()].sort()).toEqual([
            "plugin-assets/dev.note.x/assets/chunk-CqavDDau.js",
            "plugin-assets/dev.note.x/assets/fonts/Assistant-Bold.woff2",
            "plugin-assets/dev.note.x/assets/index-BQIjMPTe.js",
            "plugin-assets/dev.note.x/assets/index-Cx8Yq2Lm.css"
        ]);

        source.asked.length = 0;
        await copy.keep("dev.note.x", "http://origin", manifest, "v1");
        expect(source.asked).toEqual([]);
    });

    it("skips a hashed file it holds and fetches an unhashed one again", async () => {
        const store = memoryStore();
        const source = origin(files);
        await new PluginBundleCopy(store, source, recordingLog()).keep("dev.note.x", "http://origin", manifest, "v1");

        // A second process, as after a restart: nothing verified yet, everything in the store.
        source.asked.length = 0;
        await new PluginBundleCopy(store, source, recordingLog()).keep("dev.note.x", "http://origin", manifest, "v1");
        expect(source.asked).toEqual(["/assets/fonts/Assistant-Bold.woff2"]);
    });

    it("refuses what is not a bundle file, warns once, and tries again next time", async () => {
        const store = memoryStore();
        const source = origin({ ...files, "/assets/chunk-CqavDDau.js": { type: "text/html", body: "<h1>404</h1>" } });
        const log = recordingLog();
        const copy = new PluginBundleCopy(store, source, log);

        await copy.keep("dev.note.x", "http://origin", manifest, "v1");
        await copy.keep("dev.note.x", "http://origin", manifest, "v1");
        expect(store.objects.has("plugin-assets/dev.note.x/assets/chunk-CqavDDau.js")).toBe(false);
        expect(log.warnings).toBe(1);

        source.asked.length = 0;
        await copy.keep("dev.note.x", "http://origin", manifest, "v1");
        expect(source.asked.length).toBeGreaterThan(0);
    });

    it("answers undefined for a file it does not hold, and the bytes for one it does", async () => {
        const store = memoryStore();
        const copy = new PluginBundleCopy(store, origin(files), recordingLog());
        await copy.keep("dev.note.x", "http://origin", manifest, "v1");

        expect(await copy.open("dev.note.x", "/assets/other-AbCdEf12.js")).toBeUndefined();
        const held = await copy.open("dev.note.x", "/assets/chunk-CqavDDau.js");
        expect(held?.contentType).toBe("text/javascript");
        const chunks: Buffer[] = [];
        for await (const chunk of held!.body) {
            chunks.push(Buffer.from(chunk as Uint8Array));
        }
        expect(Buffer.concat(chunks).toString()).toBe("chunk");
    });

    it("prunes what no kept manifest names, and everything for an empty list", async () => {
        const store = memoryStore();
        const copy = new PluginBundleCopy(store, origin(files), recordingLog());
        await copy.keep("dev.note.x", "http://origin", manifest, "v1");
        await store.put("plugin-assets/dev.note.x/assets/old-ZZZZZZZZ.js", new Uint8Array(), "text/javascript");
        await store.put("plugin-assets/dev.note.y/assets/other-ZZZZZZZZ.js", new Uint8Array(), "text/javascript");

        await copy.prune("dev.note.x", [manifest]);
        expect(store.objects.has("plugin-assets/dev.note.x/assets/old-ZZZZZZZZ.js")).toBe(false);
        expect(store.objects.has("plugin-assets/dev.note.x/assets/index-BQIjMPTe.js")).toBe(true);

        await copy.prune("dev.note.x", []);
        expect([...store.objects.keys()]).toEqual(["plugin-assets/dev.note.y/assets/other-ZZZZZZZZ.js"]);
    });
});
