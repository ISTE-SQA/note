import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, offlineHeader, type RunningOrigin } from "../src/origin.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";
import { PluginAssets } from "../src/store/plugin-assets.js";

/**
 * The plugins' own code, copied before anything needs it (ADR 0105).
 *
 * The claim under test is the one the offline copy silently did not make: a chunk **nobody has
 * triggered** — a language mode, a dialog behind a menu — is on the machine anyway, because a bundle
 * that loads itself in pieces cannot be copied by watching what was asked for.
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

/** One plugin that code-splits and one that does not, which is the shape of the real registry. */
const freshRegistry = () => [
    {
        id: "dev.note.document",
        enabled: true,
        manifest: {
            frontend: {
                entry: "/assets/index-aaaa1111.js",
                css: ["/assets/style-cccc3333.css"],
                files: ["/assets/index-aaaa1111.js", "/assets/rust-bbbb2222.js", "/assets/style-cccc3333.css"]
            }
        }
    },
    { id: "dev.note.probe", enabled: true, manifest: { frontend: { entry: "/assets/probe-dddd4444.js" } } },
    // Disabled: it serves nothing, so nothing should be asked of it.
    {
        id: "dev.note.off",
        enabled: false,
        manifest: { frontend: { entry: "/assets/off-eeee5555.js", files: ["/assets/off-eeee5555.js"] } }
    }
];

/** What the fixture server is answering `/api/plugins` with, so a test can stage an upgrade. */
let registryRows = freshRegistry();

let upstream: Server | undefined;
let upstreamUrl: string;
let origin: LocalOrigin;
let running: RunningOrigin;
let session: Session;
let store: LocalStore;
let plugins: PluginAssets;
let dir: string;
let answering = true;
/** Set to answer every asset with a 429, which is what a default instance does part-way through. */
let limiting = false;
/** Every asset path the server was asked for, so a second pass can be shown to ask for nothing. */
let asked: string[] = [];
/** What the socket has been told the registry is at. `undefined` is "nothing has said yet". */
let announced: number | undefined = 100;
/** Where a complete pass writes down what it found. In the store's `meta`, as the app wires it. */
const watermarkKey = "plugin-assets";

beforeEach(async () => {
    answering = true;
    limiting = false;
    asked = [];
    announced = 100;
    registryRows = freshRegistry();
    upstream = createServer((request, response) => {
        if (!answering) {
            request.socket.destroy();
            return;
        }
        asked.push(request.url ?? "");
        if (request.url === "/api/plugins") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(registryRows));
            return;
        }
        const asset = /^\/api\/plugins\/([^/]+)\/assets(\/.+)$/.exec(request.url ?? "");
        if (asset) {
            if (limiting) {
                response.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
                response.end(JSON.stringify({ code: "rate_limited" }));
                return;
            }
            response.writeHead(200, { "content-type": "text/javascript" });
            response.end(`// ${asset[1]}${asset[2]}`);
            return;
        }
        response.writeHead(404);
        response.end();
    });
    await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", resolve));
    const address = upstream!.address();
    upstreamUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    dir = mkdtempSync(join(tmpdir(), "note-plugin-assets-"));
    mkdirSync(join(dir, "bundled"), { recursive: true });
    writeFileSync(join(dir, "bundled", "index.html"), "<!doctype html><title>bundled</title>");

    session = new Session(join(dir, "session.json"), box, log);
    session.setServerUrl(upstreamUrl);
    const sealer = loadKey(box, session.storeKey(), (value) => session.rememberStoreKey(value))!;
    store = new LocalStore(join(dir, "store.sqlite"), sealer, log);
    const shell = new ShellSource({ bundled: join(dir, "bundled"), cacheRoot: join(dir, "cache"), session, log });
    origin = new LocalOrigin({ session, shell, log, store });
    running = await origin.start();
    plugins = pass();
    // The walk copies through the window's own bearer, so there has to have been a window.
    await ask("/api/plugins", { headers: { authorization: "Bearer test-token" } });
});

afterEach(async () => {
    await origin?.stop();
    store?.close();
    await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()));
});

/** A pass with the fixture's version and watermark, so two of them share one machine's memory. */
function pass(registry: () => typeof registryRows | undefined = () => undefined): PluginAssets {
    return new PluginAssets({
        warm: (path) => origin.warm(path),
        holds: (path) => origin.holds(path),
        stored: (prefix) => store.pathsUnder(prefix),
        forget: (path) => store.forget(path),
        registry,
        version: () => announced,
        watermark: {
            read: () => store.meta(watermarkKey),
            write: (value) => store.setMeta(watermarkKey, value)
        },
        log
    });
}

const ask = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`http://127.0.0.1:${running.port}${path}`, {
        ...init,
        headers: { ...(init.headers ?? {}), [launchHeader]: running.secret }
    });

function disconnect(): void {
    answering = false;
}

describe("copying the plugins' code", () => {
    it("fetches every file a bundle declares, not only the ones something asked for", async () => {
        await plugins.run();

        const progress = plugins.progress();
        expect(progress.state).toBe("complete");
        // Three files for the document plugin, one entry for the probe. The disabled one is absent.
        expect(progress.total).toBe(4);
        expect(progress.held).toBe(4);
        expect(asked).toContain("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js");
        expect(asked.some((path) => path.includes("dev.note.off"))).toBe(false);
    });

    /**
     * The whole point, in one assertion: a chunk **nobody has ever loaded** answers with no server.
     * Before this pass existed the request had never been made, so the copy had never seen it, and a
     * plugin that code-splits failed to mount at exactly the moment nothing could fetch the piece.
     */
    it("serves a chunk nobody triggered, with the server gone", async () => {
        await plugins.run();
        disconnect();

        const answer = await ask("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js");
        expect(answer.status).toBe(200);
        expect(answer.headers.get(offlineHeader)).toBe("1");
        expect(await answer.text()).toContain("rust-bbbb2222.js");
    });

    it("asks for nothing on a second pass", async () => {
        await plugins.run();
        asked = [];

        await plugins.run();
        expect(asked).toEqual([]);
        expect(plugins.progress().state).toBe("complete");
    });

    /**
     * A plugin that names no files cannot be promised, and saying so is the difference between a
     * panel that is honest and one that says "complete" over a bundle it knows nothing about.
     */
    it("counts a plugin that does not say what it is made of", async () => {
        await plugins.run();
        expect(plugins.progress().undeclared).toBe(1);
    });

    it("says what it holds with no server, rather than nothing at all", async () => {
        await plugins.run();
        disconnect();
        // A fresh pass with the registry only in the copy: the count is still true.
        // Nothing has announced a version to this one, so it does the work rather than trusting a
        // watermark — which is the state a launch is in before its socket has connected.
        announced = undefined;
        const offlinePass = pass(() => registryRows);
        await offlinePass.run();

        const progress = offlinePass.progress();
        expect(progress.total).toBe(4);
        expect(progress.held).toBe(4);
        expect(progress.state).toBe("complete");
    });

    /**
     * The asset route has a budget of its own and a bundle is more files than a page load, so a
     * default instance says "slow down" part-way through. Spending the rest of the minute being
     * refused would take the shell's own plugin loading down with it, in the window somebody is
     * using — so the pass gives up its turn, and says so in those words rather than as a failure.
     */
    it("gives up its turn when the server says to slow down", async () => {
        limiting = true;
        await plugins.run();

        const progress = plugins.progress();
        expect(progress.state).toBe("incomplete");
        expect(progress.message).toContain("limit");
        // One chunk was tried, not all four files, and certainly not a thousand.
        expect(asked.length).toBeLessThanOrEqual(6);

        // And the next pass, on a fresh minute's budget, finishes the job.
        limiting = false;
        await plugins.run();
        expect(plugins.progress().state).toBe("complete");
    });

    /**
     * The check the whole design is for: a registry that has not moved is not looked at again. Not
     * a request, and not a thousand lookups to be told that a thousand files are where they were put.
     */
    it("asks nothing at all while the registry has not moved", async () => {
        await plugins.run();
        expect(plugins.progress().state).toBe("complete");

        // A second launch: a new pass, the same machine's watermark, the same announced version.
        asked = [];
        const later = pass();
        await later.run();

        expect(asked).toEqual([]);
        const progress = later.progress();
        expect(progress.state).toBe("complete");
        // And it can still say what it holds, out of what the last pass wrote down.
        expect(progress.total).toBe(4);
        expect(progress.held).toBe(4);
    });

    it("looks again the moment the registry moves", async () => {
        await plugins.run();
        asked = [];

        // A plugin was installed, upgraded, enabled or disabled: the number the socket carries moves.
        announced = 101;
        const later = pass();
        await later.run();

        expect(asked).toContain("/api/plugins");
        expect(later.progress().state).toBe("complete");
    });

    /**
     * A copy that was thrown away takes its watermarks with it, or the next pass is told its work is
     * already done about files that are no longer there.
     */
    it("does not trust a watermark that outlived the copy", async () => {
        await plugins.run();
        expect(store.has("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js")).toBe(true);

        store.clear();
        const later = pass();
        await later.run();

        expect(store.has("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js")).toBe(true);
    });

    /**
     * **The 180 MB.**
     *
     * A bundler content-hashes what it emits, so an upgraded plugin does not overwrite its files: it
     * arrives as new paths beside the old ones, and until this pruned them nothing ever did —
     * `LocalStore.enforce` is told in as many words to skip plugin assets when it evicts. A copy
     * measured on 2026-09-06 held 226 MB against 46 MB of its account's actual content, and the
     * difference was five superseded generations of the same fifteen bundles.
     */
    it("drops the generation an upgrade replaced", async () => {
        await plugins.run();
        expect(store.has("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js")).toBe(true);

        // The document plugin is rebuilt: same files, new hashes, and one chunk gone entirely.
        registryRows[0].manifest!.frontend = {
            entry: "/assets/index-9999zzzz.js",
            css: ["/assets/style-8888yyyy.css"],
            files: ["/assets/index-9999zzzz.js", "/assets/style-8888yyyy.css"]
        };
        announced = 101;
        await pass().run();

        for (const dead of ["index-aaaa1111.js", "rust-bbbb2222.js", "style-cccc3333.css"]) {
            expect({ dead, held: store.has(`/api/plugins/dev.note.document/assets/assets/${dead}`) }).toEqual({
                dead,
                held: false
            });
        }
        expect(store.has("/api/plugins/dev.note.document/assets/assets/index-9999zzzz.js")).toBe(true);
        expect(store.has("/api/plugins/dev.note.document/assets/assets/style-8888yyyy.css")).toBe(true);
    });

    /**
     * A plugin that declares nothing has no list for a file to be absent from, so "not wanted" would
     * mean "not known about" — and what is here for it arrived because the browser lazily asked for
     * it, which is the only evidence anything has that it is needed.
     */
    it("leaves the files of a plugin that declares none of them", async () => {
        await plugins.run();
        // The shell fetched a chunk `probe` never named, the way a lazy import does.
        store.put("/api/plugins/dev.note.probe/assets/assets/lazy-1234.js", {
            status: 200,
            contentType: "text/javascript",
            body: Buffer.from("// lazy")
        });

        announced = 101;
        await pass().run();

        expect(store.has("/api/plugins/dev.note.probe/assets/assets/lazy-1234.js")).toBe(true);
    });

    /**
     * Offline the registry is this machine's own stale copy. Pruning against it would delete the
     * bundle of every plugin installed since it was written — exactly when there is no server to
     * fetch them back from.
     */
    it("prunes nothing on a pass that could not reach the server", async () => {
        await plugins.run();
        answering = false;
        announced = 101;

        // The copy's own registry, one version behind: it declares `document`'s bundle as it was
        // *before* the chunk this machine has, so a prune against it would take a live file.
        const stale = [
            {
                id: "dev.note.document",
                enabled: true,
                manifest: {
                    frontend: {
                        entry: "/assets/index-aaaa1111.js",
                        files: ["/assets/index-aaaa1111.js"]
                    }
                }
            }
        ] as typeof registryRows;
        await pass(() => stale).run();

        expect(store.has("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js")).toBe(true);
    });

    /**
     * A pass that lost files part way has an incomplete idea of what it wants, and the ones it did
     * not manage to fetch are indistinguishable from ones it was not asked for.
     */
    it("prunes nothing on a pass that lost files part way", async () => {
        await plugins.run();
        registryRows[0].manifest!.frontend = {
            entry: "/assets/index-9999zzzz.js",
            files: ["/assets/index-9999zzzz.js"]
        };
        announced = 101;
        limiting = true;
        await pass().run();

        expect(store.has("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js")).toBe(true);
    });

    /**
     * Eviction chooses between things a person can be without. A plugin's code is not one of those:
     * dropping it to make room for a document means the document no longer opens.
     */
    it("is not evicted to make room for content", async () => {
        await plugins.run();
        // Something far over the limit, so the sort has to drop everything it is allowed to.
        store.put("/api/containers/big", {
            status: 200,
            contentType: "application/json",
            body: Buffer.alloc(64 * 1024, 1)
        });
        store.enforce({ mode: "recent", limitBytes: 1024 });

        expect(store.has("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js")).toBe(true);
        expect(store.has("/api/containers/big")).toBe(false);
    });
});
