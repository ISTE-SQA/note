import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { LocalOrigin, launchHeader, type RunningOrigin } from "../src/origin.js";
import { offlineHeader } from "../src/origin/headers.js";
import { Session } from "../src/session.js";
import { ShellSource } from "../src/shell-source.js";
import { loadKey } from "../src/store/crypto.js";
import { LocalStore } from "../src/store/store.js";
import { PluginAssets, type PluginCopyProgress } from "../src/store/plugin-assets.js";
import { tempDir } from "./harness/tmp.js";

/**
 * The plugins' own code, copied before anything needs it (ADR 0102).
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
        name: "Document",
        enabled: true,
        frontend: {
            entry: "/assets/index-aaaa1111.js",
            css: ["/assets/style-cccc3333.css"],
            files: ["/assets/index-aaaa1111.js", "/assets/rust-bbbb2222.js", "/assets/style-cccc3333.css"]
        }
    },
    { id: "dev.note.probe", name: "Probe", enabled: true, frontend: { entry: "/assets/probe-dddd4444.js" } },
    // Disabled: it serves nothing, so nothing should be asked of it.
    {
        id: "dev.note.off",
        name: "Off",
        enabled: false,
        frontend: { entry: "/assets/off-eeee5555.js", files: ["/assets/off-eeee5555.js"] }
    }
];

/** What the fixture server is answering with, so a test can stage an upgrade. */
let registryRows = freshRegistry();

/**
 * The route under test, as the platform serves it: fingerprints for everything enabled, and the file
 * lists only for the plugins the query named.
 *
 * The fingerprint is computed here the way `PluginRegistry.bundles` computes it — over the proxied
 * paths, joined — because a test that derived it some other way would pass while the two sides
 * disagreed about the one string this whole design compares.
 */
function bundlesAnswer(query: string): unknown[] {
    const named = new Set(
        new URLSearchParams(query)
            .get("files")
            ?.split(",")
            .filter((id) => id.length > 0) ?? []
    );
    return registryRows
        .filter((row) => row.enabled && row.frontend.entry)
        .map((row) => {
            const declared = [...(row.frontend.files ?? []), ...(row.frontend.css ?? [])];
            const files = [...new Set([row.frontend.entry, ...declared])].map(
                (file) => `/api/plugins/${encodeURIComponent(row.id)}/assets${file}`
            );
            return {
                id: row.id,
                name: row.name,
                version: "1.0.0",
                fingerprint: createHash("sha256").update(files.join("\n")).digest("hex").slice(0, 16),
                declared: declared.length > 0,
                ...(named.has(row.id) && { files })
            };
        });
}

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
/** Every path the server was asked for, so a second pass can be shown to ask for nothing. */
let asked: string[] = [];
/**
 * What the pass was reporting **while** it was fetching, captured on the first asset request.
 *
 * The end of a pass has no `current` and no `phase` by design — nothing is happening any more — so
 * the only honest way to test the live half is to look at it from inside the fetch it is doing.
 */
let whileFetching: PluginCopyProgress | undefined;
/** Called on every asset request, so a test can move the registry in the middle of a pass. */
let onAsset: (() => void) | undefined;
/** The pass {@link pass} made last, which is the one a fetch belongs to. */
let watched: PluginAssets;
/** What the socket has been told the registry is at. `undefined` is "nothing has said yet". */
let announced: number | undefined = 100;
/** Where a pass writes down what it learned. In the store's `meta`, as the app wires it. */
const watermarkKey = "plugin-assets";

beforeEach(async () => {
    answering = true;
    limiting = false;
    asked = [];
    whileFetching = undefined;
    onAsset = undefined;
    announced = 100;
    registryRows = freshRegistry();
    upstream = createServer((request, response) => {
        if (!answering) {
            request.socket.destroy();
            return;
        }
        asked.push(request.url ?? "");
        const [path, query = ""] = (request.url ?? "").split("?");
        if (path === "/api/plugins/bundles") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(bundlesAnswer(query)));
            return;
        }
        const asset = /^\/api\/plugins\/([^/]+)\/assets(\/.+)$/.exec(path ?? "");
        if (asset) {
            if (limiting) {
                response.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
                response.end(JSON.stringify({ code: "rate_limited" }));
                return;
            }
            whileFetching ??= watched.progress();
            onAsset?.();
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

    dir = tempDir("note-plugin-assets-");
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
    await ask("/api/plugins/bundles", { headers: { authorization: "Bearer test-token" } });
    asked = [];
});

afterEach(async () => {
    await origin?.stop();
    store?.close();
    await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()));
});

/**
 * A pass with the fixture's version and watermark, so two of them share one machine's memory.
 *
 * The most recently made one is what {@link whileFetching} looks at: several tests run a second pass
 * over the first one's copy, and the interesting report belongs to whichever is actually fetching.
 */
function pass(verify = false): PluginAssets {
    watched = new PluginAssets({
        warm: (path) => origin.warm(path),
        holds: (path) => origin.holds(path),
        stored: (prefix) => store.pathsUnder(prefix),
        forget: (path) => store.forget(path),
        version: () => announced,
        verify: () => verify,
        watermark: {
            read: () => store.meta(watermarkKey),
            write: (value) => store.setMeta(watermarkKey, value)
        },
        log
    });
    return watched;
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
        // Two questions and then the files: what the bundles are, then what the ones that moved are
        // made of. There was nothing written down, so on this pass that is both of them. The comma
        // arrives encoded because `url()` encodes what it is given, and the URL is a cache key as
        // well as a request — one spelling on both sides is the whole point of building it there.
        expect(asked[0]).toBe("/api/plugins/bundles");
        expect(decodeURIComponent(asked[1]!)).toBe("/api/plugins/bundles?files=dev.note.document,dev.note.probe");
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
     * **And the window asks for nothing either, with the server right there.**
     *
     * The names above are hex, and every file Vite actually emits is not — `index-of8ghswA.js`. The
     * origin used to recognise a content-hashed plugin asset by hex alone, so with a server connected
     * it forwarded 1182 of the 1193 first-party files upstream on every load, however complete the
     * copy was. A copy that is complete and still asks is the per-file check this design exists to
     * avoid, done by a different part of the app.
     */
    it("answers a Vite-named file from the copy while the server is up", async () => {
        registryRows = [
            {
                id: "dev.note.document",
                name: "Document",
                enabled: true,
                frontend: {
                    entry: "/assets/index-of8ghswA.js",
                    css: ["/assets/style-C_eisQCp.css"],
                    files: ["/assets/index-of8ghswA.js", "/assets/rust-DCl_8MCW.js", "/assets/style-C_eisQCp.css"]
                }
            }
        ];
        await plugins.run();
        expect(plugins.progress().state).toBe("complete");
        asked = [];

        for (const file of ["index-of8ghswA.js", "rust-DCl_8MCW.js", "style-C_eisQCp.css"]) {
            const answer = await ask(`/api/plugins/dev.note.document/assets/assets/${file}`);
            expect(answer.status).toBe(200);
            expect(await answer.text()).toContain(file);
        }
        expect(asked).toEqual([]);
    });

    /**
     * **A plugin rebuilt while a pass is copying another one** (ADR 0102).
     *
     * The platform adopts rebuilds on its own now, and a shared package re-hashes every plugin, so a
     * second announcement landing while the first one's pass is still fetching is the ordinary case.
     * The gateway asks for a run each time the registry moves. That run used to be refused because
     * one was in progress, and the running pass then wrote the *new* version down beside the lists it
     * had fetched before it — so the copy called itself settled and the second plugin's code never
     * arrived.
     */
    it("follows a registry that moves in the middle of a pass", async () => {
        await plugins.run();
        expect(plugins.progress().state).toBe("complete");

        // The document plugin is rebuilt, and the gateway hears about it.
        registryRows[0]!.frontend = {
            entry: "/assets/index-aaaa9999.js",
            css: ["/assets/style-cccc3333.css"],
            files: ["/assets/index-aaaa9999.js", "/assets/rust-bbbb2222.js", "/assets/style-cccc3333.css"]
        };
        announced = 101;

        // And while that pass is fetching, the probe is rebuilt too — announced exactly as the socket
        // would announce it, by asking for a run.
        let moved = false;
        onAsset = () => {
            if (moved) {
                return;
            }
            moved = true;
            registryRows[1] = {
                id: "dev.note.probe",
                name: "Probe",
                enabled: true,
                frontend: { entry: "/assets/probe-ffff6666.js" }
            };
            announced = 102;
            void plugins.run();
        };

        await plugins.run();

        expect(origin.holds("/api/plugins/dev.note.document/assets/assets/index-aaaa9999.js")).toBe(true);
        expect(origin.holds("/api/plugins/dev.note.probe/assets/assets/probe-ffff6666.js")).toBe(true);
        expect(plugins.progress().state).toBe("complete");

        // And what it wrote down is true: the next pass at this version has nothing to ask.
        asked = [];
        await plugins.run();
        expect(asked).toEqual([]);
    });

    /**
     * **Asked while a pass is copying, it settles when the copying does.** The gateway starts a pass
     * on every welcome, so somebody else's `await run()` — the one made just before the network goes —
     * used to come back at once, and the machine went offline holding part of a bundle.
     */
    it("does not answer a run asked mid-pass until the files are here", async () => {
        let joined: Promise<void> | undefined;
        onAsset = () => {
            joined ??= plugins.run();
        };
        const first = plugins.run();
        while (joined === undefined) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }

        await joined;
        expect(origin.holds("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js")).toBe(true);
        expect(origin.holds("/api/plugins/dev.note.probe/assets/assets/probe-dddd4444.js")).toBe(true);
        expect(plugins.progress().state).toBe("complete");
        await first;
    });

    /**
     * A plugin that names no files cannot be promised, and saying so is the difference between a
     * panel that is honest and one that says "complete" over a bundle it knows nothing about.
     */
    it("counts a plugin that does not say what it is made of", async () => {
        await plugins.run();
        expect(plugins.progress().undeclared).toBe(1);
    });

    /**
     * Nothing has announced a version to this pass, so it cannot take the cheap way out — which is
     * the state a launch is in before its socket has connected — and the server is gone, so it
     * cannot ask. What it still has is what the last pass wrote down, and that is a true answer to
     * the question the panel is asking.
     */
    it("says what it holds with no server, rather than nothing at all", async () => {
        await plugins.run();
        disconnect();
        announced = undefined;
        const offlinePass = pass();
        await offlinePass.run();

        const progress = offlinePass.progress();
        expect(progress.total).toBe(4);
        expect(progress.held).toBe(4);
        expect(progress.state).toBe("complete");
    });

    /** And with nothing written down and no server, it says so rather than claiming a total of zero. */
    it("says nobody has looked yet, on a machine that never managed a pass", async () => {
        disconnect();
        announced = undefined;
        const first = pass();
        await first.run();

        expect(first.progress().state).toBe("unknown");
        expect(first.progress().message).toContain("Waiting");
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

        // One request, and it is the cheap one: fifteen fingerprints, no file lists, no assets.
        expect(asked).toEqual(["/api/plugins/bundles"]);
        expect(later.progress().state).toBe("complete");
        expect(later.progress().total).toBe(4);
    });

    /**
     * **What the version-first protocol is for** (ADR 0102). One plugin was rebuilt; the other was
     * not. The pass asks what the bundles are, sees one fingerprint move, and asks for that one
     * plugin's paths — the probe's file list is never sent, its files are never looked up, and
     * nothing of its is fetched.
     */
    it("asks for the files of the plugin that moved, and of no other", async () => {
        await plugins.run();
        asked = [];

        registryRows[0].frontend = {
            entry: "/assets/index-9999zzzz.js",
            css: [],
            files: ["/assets/index-9999zzzz.js"]
        };
        announced = 101;
        await pass().run();

        expect(asked[0]).toBe("/api/plugins/bundles");
        expect(decodeURIComponent(asked[1]!)).toBe("/api/plugins/bundles?files=dev.note.document");
        expect(asked.some((path) => path.includes("dev.note.probe"))).toBe(false);
        expect(asked).toContain("/api/plugins/dev.note.document/assets/assets/index-9999zzzz.js");
    });

    /**
     * The development mode, and the one thing a fingerprint cannot see: a file that left the copy
     * some way this code does not know about. `verify` puts the fingerprints aside and checks every
     * file of every plugin, whatever the registry version says.
     */
    it("checks every file when verify is on, and puts back what is missing", async () => {
        await plugins.run();
        store.forget("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js");
        asked = [];

        await pass(true).run();

        expect(asked.map((path) => decodeURIComponent(path))).toContain(
            "/api/plugins/bundles?files=dev.note.document,dev.note.probe"
        );
        expect(store.has("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js")).toBe(true);
    });

    /** And without it, the same missing file is not noticed until something else moves. */
    it("trusts its own record when verify is off", async () => {
        await plugins.run();
        store.forget("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js");
        asked = [];

        await pass().run();

        expect(asked).toEqual([]);
        expect(store.has("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js")).toBe(false);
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
        registryRows[0].frontend = {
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
     * A pass that could not reach the server knows nothing new about what any bundle is made of, so
     * it drops nothing: "not wanted" and "not known about" are the same state here, and one of them
     * would delete a live file exactly when there is no server to fetch it back from.
     */
    it("prunes nothing on a pass that could not reach the server", async () => {
        await plugins.run();
        answering = false;
        announced = 101;

        await pass().run();

        expect(store.has("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js")).toBe(true);
    });

    /**
     * A pass that lost files part way has an incomplete idea of what it wants, and the ones it did
     * not manage to fetch are indistinguishable from ones it was not asked for.
     */
    it("prunes nothing on a pass that lost files part way", async () => {
        await plugins.run();
        registryRows[0].frontend = {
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
        // Random, because the store compresses what it can (ADR 0005) and 64 KiB of one repeated
        // byte is a row too small to put any pressure on the limit at all.
        store.put("/api/containers/big", {
            status: 200,
            contentType: "application/json",
            body: randomBytes(64 * 1024)
        });
        store.enforce({ mode: "recent", limitBytes: 1024 });

        expect(store.has("/api/plugins/dev.note.document/assets/assets/rust-bbbb2222.js")).toBe(true);
        expect(store.has("/api/containers/big")).toBe(false);
    });
});

/**
 * What the pass says about itself, which is a different question from what it copied.
 *
 * Everything above is about the files. This is about the sentence a person reads while they wait:
 * the panel used to say "copying" for the whole of a pass over fifteen bundles and could name
 * neither which plugin it was on nor whether the cheap check had found anything to do. Both facts
 * were in this class already and were thrown away on the way out.
 */
describe("what a pass reports", () => {
    it("names the plugin whose files are being fetched, and how far through it is", async () => {
        await plugins.run();

        expect(whileFetching?.phase).toBe("fetching");
        expect(whileFetching?.current?.name).toBeTruthy();
        // A name a person would recognise, not the id it is keyed by.
        expect(["Document", "Probe"]).toContain(whileFetching?.current?.name);
        expect(whileFetching?.current?.total).toBeGreaterThan(0);
    });

    it("says how many bundles it asked about and how many had moved", async () => {
        await plugins.run();

        // The first pass: two enabled plugins, both of which this machine had never seen.
        expect(plugins.progress().checked).toEqual({ plugins: 2, moved: 2 });

        const second = pass();
        announced = 101;
        await second.run();

        // The second: the same two asked about, and neither has changed — which is the whole of ADR
        // 0102 and was, until this field, indistinguishable from a pass that did nothing.
        expect(second.progress().checked).toEqual({ plugins: 2, moved: 0 });
    });

    it("lists a row per plugin, so what is missing can be named rather than counted", async () => {
        await plugins.run();

        const rows = plugins.progress().bundles ?? [];
        expect(rows.map((row) => row.name).sort()).toEqual(["Document", "Probe"]);
        const document = rows.find((row) => row.id === "dev.note.document")!;
        expect(document).toMatchObject({ files: 3, held: 3, declared: true });
        // The plugin that named no files is marked as such: nothing can be promised about the rest
        // of a bundle that did not say what it is made of.
        expect(rows.find((row) => row.id === "dev.note.probe")?.declared).toBe(false);
    });

    it("keeps the rows when there is no server, because they are what answers the panel then", async () => {
        await plugins.run();
        answering = false;
        announced = 101;

        const offline = pass();
        await offline.run();

        expect(offline.progress().state).toBe("complete");
        expect(offline.progress().bundles?.length).toBe(2);
    });

    it("names the plugin that moved, and only that one, while it is fetching it", async () => {
        await plugins.run();
        // One plugin rebuilt: new content hashes, so a new fingerprint for it and for nothing else.
        registryRows[0].frontend = {
            entry: "/assets/index-9999zzzz.js",
            css: ["/assets/style-8888yyyy.css"],
            files: ["/assets/index-9999zzzz.js", "/assets/rust-7777xxxx.js", "/assets/style-8888yyyy.css"]
        };
        announced = 101;
        whileFetching = undefined;

        const second = pass();
        await second.run();

        expect(second.progress().checked).toEqual({ plugins: 2, moved: 1 });
        expect(whileFetching?.current?.name).toBe("Document");
    });
});
