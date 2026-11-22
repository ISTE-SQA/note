import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, posix, sep } from "node:path";
import type { ServerResponse } from "node:http";
import type { Logger } from "./logger.js";
import type { Session } from "./session.js";

/**
 * Where the shell comes from.
 *
 * The installer carries a build of `@note/client`, and that build is the **floor**, not the ceiling:
 * the app prefers the shell the configured server is serving, and caches it. Upgrading the server
 * therefore upgrades every desktop client, the same way it already upgrades every browser — which is
 * the whole reason there is no auto-updater for the native part.
 *
 * The policy is the one `packages/client/public/sw.js` already describes, moved into the main process
 * and made durable:
 *
 * - `index.html` is **network-first** with a short timeout, then the cache, then the bundled copy. A
 *   deploy is picked up on the next launch and a server that is down is not a blank window.
 * - Everything under `/assets/` is **cache-first, for ever**, because Vite content-hashes every file
 *   it emits. A name that is in the cache cannot have changed.
 * - **Everything else is asked about once per launch, not once per request.** A path that is not
 *   content-hashed can change under its name, so a cache-first answer for one is a file frozen at
 *   whatever it said the first time — but re-fetching each of them on every request is the same
 *   question asked a hundred times, and the answer is almost always "the same shell as before".
 *
 *   So the build says which build it is. `native-contract.json` carries a digest of the whole output
 *   (`packages/client/native-contract.ts`), this compares it with the one the cache was filled from,
 *   and **a matching stamp means the whole cache is this build's** —
 *   served without asking anything, for every file, for the life of the launch. A stamp that has
 *   moved drops the entries whose names are not their identity and keeps the hashed ones, which
 *   cannot have changed. A server that declares no stamp at all — a development server, or one older
 *   than this — falls back to asking every time, which is what this did before.
 *
 * ### A development server is not a deployment
 *
 * `npm run desktop:dev` points the app at Vite on 4242, and that server is a different animal: its
 * `index.html` pulls in `/@vite/client`, its modules live at `/src/*` and change on every keystroke,
 * and the dependency URLs they import carry a hash that a restart of Vite invalidates. None of that
 * can be cached — the client's own service worker says so in as many words and refuses to precache a
 * development shell — and none of it can work with no server, because a Vite module graph *is* the
 * server.
 *
 * So a shell with Vite's client in it is **used live and never written down**, and what a launch with
 * no server falls back to is the installer's build, which is a real one. Caching one cost a day:
 * yesterday's `/src/main.ts` was served from the cache today, importing
 * `/node_modules/.vite/deps/vue.js?v=<yesterday's hash>` — 404, and a blank window with a console
 * full of Vite talking to itself.
 *
 * ### The contract, and why a shell can be refused
 *
 * The preload exposes an API — window controls, the offline settings, the outbox — and a shell from a
 * newer server may want more of it than this installer has. So the client build declares the minimum
 * native contract it needs, in `native-contract.json` beside `index.html`, and a shell that needs more
 * than {@link nativeContract} is **not loaded**: the app falls back to its bundled build and says a
 * new installer is available. Without that, upgrading the server would brick every desktop client
 * nobody had reinstalled — which is exactly the failure that makes people stop upgrading servers.
 */

/**
 * What this build of the desktop app offers a shell.
 *
 * Raise it when the preload gains something a shell may rely on. Never lower it, and never reuse a
 * number: a client build compares against it with `<=`.
 *
 * **3 is the 1.0.0 floor** (ADR 0130). Nothing was added to the preload for it; the number went up
 * to *use* the mechanism in the other direction. Every 0.x app declares 2 or less, and 1.0.0's shell
 * asks for 3, so an old app never loads it — it keeps its own build and says a new installer is
 * available, which is what makes it safe for the shell to have dropped the branches that carried
 * those apps' missing IPC fields.
 *
 * **4 is the operating system's notifications** (ADR 0053): `notify` and `onNotificationActivated`.
 * The client's `shellNativeContract` stays at 3 and feature-detects them instead of asking for 4 —
 * raising the floor would refuse this shell to every app installed today, to deliver a toast.
 *
 * **5 is the system clock**: `clock`, the region and hour cycle the operating system writes times in
 * (`clock.ts`). Feature-detected in the same way — an app without it formats dates as it always did.
 */
export const nativeContract = 5;

/** Bytes and the type they should be served as. */
interface Answer {
    bytes: Buffer;
    type: string;
}

/**
 * What the app is running, and where it got it — the other half of the code check.
 *
 * The plugin copy has said how much of the plugins' code is here since ADR 0102; **the shell's own
 * code said nothing at all**, and it is the half that decides whether a window opens. Everything
 * here was already known to this class and thrown away: which build the server declared, whether the
 * cache is that build's, how much of it is on the disk, and — the one that answers "is this app
 * actually using its copy?" — where each file served this launch came from.
 *
 * It is a *report*, not a state machine: nothing branches on it. See `OfflineSection.vue`.
 */
export interface ShellReport {
    /**
     * Where the shell is coming from **now**, which is not the same as where it came from once.
     *
     * `server` is the ordinary online launch; `cache` is this machine's copy of a build the server
     * confirmed, or the only thing there is when the server did not answer; `bundled` is the
     * installer's floor, which is what a refused contract or an empty cache falls back to;
     * `development` is a Vite shell, used live and never written down.
     */
    source: "server" | "cache" | "bundled" | "development";
    /** The build the server declared in `native-contract.json`, if it declared one. */
    build?: string;
    /**
     * Whether the cache was filled from the build the server is serving.
     *
     * This is the whole of the launch's cheap path: a matching stamp means every file may be served
     * from the disk without asking, and a person looking at a slow launch wants to know which of the
     * two happened.
     */
    trusted: boolean;
    /** When `refresh()` last asked the server. Absent until it has. */
    checkedAt?: string;
    /** What this machine holds for this server, in files and bytes. */
    cached: { files: number; bytes: number };
    /** Set when the server's shell needs a newer installer than this one (ADR 0002). */
    refused?: { needs: number; have: number };
    /** Files answered this launch, by where the answer came from. The evidence for `source`. */
    served: { cache: number; server: number; bundled: number };
    /** What happened, when what happened is not simply "it worked". */
    message?: string;
}

/** Where the cache remembers what each file was served as. */
const typeIndexName = ".note-types.json";
/** Where it remembers which build it was filled from. See {@link ShellSource.trusted}. */
const stampName = ".note-shell.json";

export interface ShellSourceOptions {
    /** Where the installer's copy of the shell lives. Read-only, and always present. */
    bundled: string;
    /** Where fetched copies are kept, one directory per server. */
    cacheRoot: string;
    session: Session;
    log: Logger;
}

/**
 * How long a failure to reach the server stands for.
 *
 * One page load asks for the shell and then for everything it imports, and with no server every one
 * of those would otherwise wait for its own connection to fail — on a remote address, a timeout each.
 * The first failure answers for the rest of the load; a few seconds later something may try again,
 * which is what makes a server that comes back mid-session reachable without a restart.
 */
const unreachableFor = 5_000;

/**
 * Decides which shell the window loads — the server's when it can be had and fits this
 * installer, the cached or bundled one otherwise — and keeps the cache. See the module comment.
 */
export class ShellSource {
    /** Set when the server's shell asked for more than this installer offers. */
    private refused: { needs: number } | undefined;
    /** Set when what the server is serving is a Vite development shell. See the class comment. */
    private development = false;
    /**
     * Set when the server named a build and the cache was filled from that same build.
     *
     * The whole point of the stamp: it turns "has this file changed?", asked per request and
     * answerable only by asking the server, into "is this the same shell?", asked once at launch.
     */
    private trusted = false;
    /** Whether a stamp is on disk, which is what lets the cache answer before the check has run. */
    private hasStamp: boolean | undefined;
    /** When the network is worth asking again, after one attempt failed. */
    private unreachableUntil = 0;
    private readonly typeIndex = new Map<string, Record<string, string>>();
    private checked = false;
    /** What the last `refresh()` found, for {@link report}. */
    private lastCheck: { at: string; build?: string; message?: string } | undefined;
    /** Files answered this launch, by source. Counted where the answer is produced. */
    private readonly served = { cache: 0, server: 0, bundled: 0 };
    /** The last measurement of the cache directory, and when it was taken. See {@link report}. */
    private measured: { at: number; files: number; bytes: number } | undefined;

    constructor(private readonly options: ShellSourceOptions) {}

    /** Whether the app is running its bundled shell because the server's wanted a newer installer. */
    get outdated(): { needs: number; have: number } | undefined {
        return this.refused ? { needs: this.refused.needs, have: nativeContract } : undefined;
    }

    /**
     * What this launch did about the shell, for somebody looking rather than for anything to branch on.
     *
     * `source` is a reading of the same facts the class already keeps, in the order they decide the
     * question: a development shell is never written down; a refused contract means the installer's
     * copy whatever else is true; a stamp that matched means every file is answered off this disk
     * without asking; otherwise the server was asked and answered, or it was not and what is here is
     * all there is. `served` is the evidence underneath — three counters that say where the files
     * actually came from — because the whole point of the stamp is a claim about traffic that nobody
     * could previously see.
     */
    report(): ShellReport {
        const refused = this.outdated;
        const cached = this.measure();
        /*
         * **Where most of this window's code actually came from**, and only failing that what the
         * launch's check implies.
         *
         * The first spelling read `trusted` as "from the cache", which is wrong on the one launch
         * that matters most: the launch that *fills* the cache confirms the build and then fetches
         * every file from the server. A stamp is a statement about the next launch.
         */
        const answered = Object.entries(this.served).sort(([, a], [, b]) => b - a)[0];
        const source = this.development
            ? "development"
            : refused
              ? "bundled"
              : answered && answered[1] > 0
                ? (answered[0] as "cache" | "server" | "bundled")
                : this.trusted || cached.files > 0
                  ? "cache"
                  : this.lastCheck?.build
                    ? "server"
                    : "bundled";
        return {
            source,
            trusted: this.trusted,
            cached,
            served: { ...this.served },
            ...(this.lastCheck?.build && { build: this.lastCheck.build }),
            ...(this.lastCheck && { checkedAt: this.lastCheck.at }),
            ...(refused && { refused }),
            ...(this.lastCheck?.message && { message: this.lastCheck.message }),
            ...(!this.checked && { message: "The server has not been asked yet." })
        };
    }

    /**
     * How much of this server's shell is on the disk.
     *
     * Measured rather than counted as it goes, because files arrive by three paths and leave by two
     * and a counter kept alongside would be a second truth to get wrong. It is a few hundred entries,
     * and the panel that asks polls every two seconds, so the answer is held for a moment.
     */
    private measure(): { files: number; bytes: number } {
        if (this.measured && Date.now() - this.measured.at < 5000) {
            return { files: this.measured.files, bytes: this.measured.bytes };
        }
        const dir = this.cacheDir();
        const total = { files: 0, bytes: 0 };
        const walk = (at: string): void => {
            for (const entry of readdirSync(at, { withFileTypes: true })) {
                const path = join(at, entry.name);
                if (entry.isDirectory()) {
                    walk(path);
                } else if (entry.name !== typeIndexName && entry.name !== stampName) {
                    total.files += 1;
                    total.bytes += statSync(path).size;
                }
            }
        };
        if (dir && existsSync(dir)) {
            try {
                walk(dir);
            } catch (error) {
                this.options.log.debug({ err: error, dir }, "could not measure the shell cache");
            }
        }
        this.measured = { at: Date.now(), ...total };
        return total;
    }

    /**
     * Asks the server what it is serving, once per launch, **behind the window** (ADR 0002).
     *
     * Failing is normal — this is an application that is expected to run with no network — and the
     * only consequence is that the cached or bundled shell is used.
     *
     * It used to be awaited before the window opened, so that the first paint was the newest shell
     * rather than the previous one replaced a second later. Against a slow server that is four
     * seconds of nothing on screen before anything starts, and another four when the build has moved
     * — in front of an app whose whole point is that it is holding everything already. So the window
     * opens on what this machine has and this runs behind it; `changed` is the caller's cue to reload
     * it, and is false for the launch where the server is serving exactly what the cache holds, which
     * is nearly every launch.
     */
    async refresh(): Promise<{ changed: boolean }> {
        this.checked = true;
        const server = this.options.session.serverUrl();
        if (!server) {
            this.lastCheck = { at: new Date().toISOString(), message: "No server is configured yet." };
            return { changed: false };
        }
        try {
            const contract = await this.fetchText(new URL("/native-contract.json", server), 4000);
            const needs = declaredContract(contract);
            if (needs > nativeContract) {
                this.refused = { needs };
                this.lastCheck = {
                    at: new Date().toISOString(),
                    message: `This server's shell needs desktop app ${needs}; this one offers ${nativeContract}.`
                };
                this.options.log.warn(
                    { needs, have: nativeContract },
                    "the server's shell needs a newer desktop app; using the bundled one"
                );
                // Whatever the window is showing, it is not the installer's copy, which is the only
                // one this app may run against that server.
                return { changed: true };
            }
            this.refused = undefined;

            /*
             * The cheap question first. A build that matches the one the cache was filled from needs
             * no further conversation at all: not the index, not the stylesheet, not `theme.js`.
             * That is the difference between a launch that costs one request and a launch that costs
             * one per file, and between a *request* that costs a round trip and one that does not.
             */
            const build = declaredBuild(contract);
            if (build && build === this.stamp()) {
                this.development = false;
                this.trusted = true;
                this.lastCheck = { at: new Date().toISOString(), build };
                this.options.log.info({ build }, "the server is serving the shell this machine has");
                return { changed: false };
            }

            return await this.takeIndex(server, build);
        } catch (error) {
            // Nothing else this launch should wait on the same address to fail again.
            this.unreachableUntil = Date.now() + unreachableFor;
            this.lastCheck = {
                at: new Date().toISOString(),
                message: "The server could not be reached, so this machine's own copy is being used."
            };
            this.options.log.info({ err: error }, "could not reach the server for the shell; using what is here");
            return { changed: false };
        }
    }

    /**
     * Fetches the index of a build this machine does not hold (or of a server that declares none) and
     * writes it in; `changed` unless the server did not answer for it. A failure is thrown, for
     * {@link refresh} to answer as an unreachable server.
     */
    private async takeIndex(server: string, build: string | undefined): Promise<{ changed: boolean }> {
        const html = await this.fetchText(new URL("/index.html", server), 4000);
        if (!html) {
            this.lastCheck = {
                at: new Date().toISOString(),
                ...(build && { build }),
                message: "The server did not answer for the shell. What is here is being used."
            };
            return { changed: false };
        }
        if (isDevelopmentShell(html)) {
            this.developmentServer();
            return { changed: true };
        }
        this.development = false;
        if (build) {
            // A different build. What Vite hashed is safe by name and stays; everything else is
            // a name that can now mean different bytes, so it goes rather than being revalidated
            // one request at a time — and it goes *before* the new index is written, or the
            // first thing dropped is the file just fetched.
            this.dropMutable();
            this.rememberStamp(build);
            this.trusted = true;
        }
        this.write("/index.html", Buffer.from(html, "utf8"), "text/html; charset=utf-8");
        this.lastCheck = {
            at: new Date().toISOString(),
            ...(build && { build }),
            ...(build ? {} : { message: "This server declares no build, so every file is asked about." })
        };
        this.options.log.info({ ...(build && { build }) }, "refreshed the shell from the server");
        return { changed: true };
    }

    /**
     * What to do about a server that is serving a development shell: use it, keep nothing, and throw
     * away anything an earlier launch kept.
     *
     * The second half is the recovery. A cache filled from Vite is not merely useless — it is
     * actively wrong, because it answers `/src/main.ts` with a copy from a session whose dependency
     * hashes are gone. Dropping the whole directory is safe by construction: every file in it can be
     * fetched again, and the one that cannot is the installer's, which is not in here.
     */
    private developmentServer(): void {
        if (!this.development) {
            this.development = true;
            this.options.log.info("the server is a development server; its shell is used live and never cached");
        }
        this.lastCheck = {
            at: new Date().toISOString(),
            message: "This server runs a development shell, which is used live and never kept."
        };
        const dir = this.cacheDir();
        if (!dir || !existsSync(dir)) {
            return;
        }
        try {
            rmSync(dir, { recursive: true, force: true });
            this.typeIndex.delete(dir);
            this.options.log.info({ dir }, "dropped a shell cache written from a development server");
        } catch (error) {
            this.options.log.warn({ err: error, dir }, "could not drop the development shell cache");
        }
    }

    /**
     * Answers one request for a shell file, from whichever of the three sources {@link sources} says.
     *
     * **The content type is the one the server sent**, not one guessed from the extension. Guessing
     * works for a built shell, where everything is a hashed file under `/assets/`, and falls apart
     * against a development server: `/@vite/client` has no extension and `/src/main.ts` has the wrong
     * one, and a module served as `text/html` or `application/octet-stream` is a module the browser
     * refuses. Only the bundled copy, which nobody sent, is typed by its name.
     *
     * The single-page fallback happens **after** the network has been asked, not before. A deep link
     * is answered by any real server with the shell already; the fallback is what makes one work with
     * no server there at all.
     */
    async serve(pathname: string, response: ServerResponse): Promise<void> {
        const wanted = this.resolve(pathname);
        const found =
            (await this.sources(wanted)) ??
            // Nothing by that name, offline: if it could be a client route, it is one.
            (extname(wanted) === "" ? await this.index() : undefined);

        if (!found) {
            response.writeHead(404, { "content-type": "text/plain" });
            response.end("Not found");
            return;
        }
        response.writeHead(200, {
            "content-type": found.type,
            // The shell's own CSP is a `<meta>` the build injects (`packages/client/csp.ts`). What a
            // meta policy cannot carry is `frame-ancestors`, which is why it is a header here — the
            // same division of labour the production nginx image has. The sandbox (ADR 0225) is the
            // one page the shell frames, so it alone may be framed by its own origin.
            "content-security-policy": wanted.startsWith("/sandbox/")
                ? "frame-ancestors 'self';"
                : "frame-ancestors 'none';",
            "x-content-type-options": "nosniff",
            "cache-control": contentHashed(wanted) ? "public, max-age=31536000, immutable" : "no-store"
        });
        response.end(found.bytes);
    }

    /**
     * The cache, the server and the installer's copy, in the order this particular path deserves.
     *
     * Content-hashed names are asked of the cache first because the answer cannot have changed and a
     * request would be a round trip to be told so.
     *
     * **A stamped cache is asked first too** (ADR 0002). The stamp names the build every file in the
     * cache came from, so what it answers with is a whole coherent shell — this machine's, possibly
     * one deploy behind. Asking the server first for the index and the handful of other mutable names
     * is a round trip *per file* in front of the first paint, on a connection that may be the reason
     * somebody is glad this app keeps a copy at all. The check runs behind the window now and reloads
     * it if the build has really moved, which is the same bargain the tree and a plugin view make.
     *
     * With no stamp there is nothing to be coherent about — a cache half-filled by a launch that
     * never confirmed a build — and the server is asked first, as it always was.
     */
    private async sources(wanted: string): Promise<Answer | undefined> {
        if (this.trusted || this.stamped() || contentHashed(wanted)) {
            return (await this.fromCache(wanted)) ?? (await this.fromServer(wanted)) ?? this.fromBundle(wanted);
        }
        return (await this.fromServer(wanted)) ?? (await this.fromCache(wanted)) ?? this.fromBundle(wanted);
    }

    /** Whether this cache knows which build filled it. Read once per launch; `refresh` rewrites it. */
    private stamped(): boolean {
        this.hasStamp ??= this.stamp() !== undefined;
        return this.hasStamp;
    }

    /** The shell itself, for a path that named no file and no server answered. */
    private async index(): Promise<Answer | undefined> {
        return (await this.fromCache("/index.html")) ?? this.fromBundle("/index.html");
    }

    // --- internals --------------------------------------------------------------------------------

    /**
     * The path to ask for, keeping the query and refusing anything that climbs out of the cache.
     *
     * **The query is part of the request**, not decoration. A development server answers
     * `styles.css?inline` with a JavaScript module and `styles.css` with a stylesheet, so dropping it
     * fetched the wrong thing and then cached the wrong thing under the right name. A built shell has
     * no query on anything — Vite puts the hash in the file name — so keeping it costs production
     * nothing and is what makes the app usable against a dev server at all.
     */
    private resolve(pathname: string): string {
        return shellRequestPath(pathname);
    }

    /**
     * Where a request is cached, or nothing when it must not be.
     *
     * A request with a query is fetched every time. Its answer depends on something that is not its
     * name, so a file named after the path alone would be a cache that lies — and in a built shell
     * there are no such requests, so nothing is lost by not trying to be clever about it.
     */
    private cachePath(wanted: string): string | undefined {
        return wanted.includes("?") ? undefined : wanted;
    }

    private cacheDir(): string | undefined {
        const server = this.options.session.serverUrl();
        if (!server) {
            return undefined;
        }
        // Keyed by server, so switching servers — or having two accounts on two instances — never
        // mixes one deployment's assets into another's.
        const key = createHash("sha256").update(server).digest("hex").slice(0, 16);
        return join(this.options.cacheRoot, key);
    }

    private async fromCache(pathname: string): Promise<Answer | undefined> {
        if (this.refused || this.development) {
            return undefined;
        }
        const dir = this.cacheDir();
        const key = this.cachePath(pathname);
        if (!dir || !key) {
            return undefined;
        }
        const file = join(dir, key.replaceAll("/", sep));
        if (!isFile(file)) {
            return undefined;
        }
        const bytes = readFileSync(file);
        // A cache written before this file refused to keep a development shell, or by a launch that
        // never reached the server to find out it was one. It is recognised on the way out and thrown
        // away, so the app recovers by being opened rather than by somebody deleting a directory.
        if (key === "/index.html" && isDevelopmentShell(bytes.toString("utf8"))) {
            this.developmentServer();
            return undefined;
        }
        this.served.cache += 1;
        return { bytes, type: this.types(dir)[key] ?? contentType(key) };
    }

    private async fromServer(pathname: string): Promise<Answer | undefined> {
        if (this.refused) {
            return undefined;
        }
        const server = this.options.session.serverUrl();
        if (!server) {
            return undefined;
        }
        if (Date.now() < this.unreachableUntil) {
            return undefined;
        }
        try {
            const response = await fetch(new URL(pathname, server), { signal: AbortSignal.timeout(10_000) });
            // It answered, whatever it answered. The next request may go straight out.
            this.unreachableUntil = 0;
            if (!response.ok) {
                return undefined;
            }
            const bytes = Buffer.from(await response.arrayBuffer());
            const type = response.headers.get("content-type") ?? contentType(pathname);
            this.write(pathname, bytes, type);
            this.served.server += 1;
            return { bytes, type };
        } catch {
            this.unreachableUntil = Date.now() + unreachableFor;
            return undefined;
        }
    }

    private fromBundle(pathname: string): Answer | undefined {
        const key = this.cachePath(pathname);
        if (!key) {
            return undefined;
        }
        const file = join(this.options.bundled, key.replaceAll("/", sep));
        if (!isFile(file)) {
            return undefined;
        }
        this.served.bundled += 1;
        // Nobody sent this one, so its name is all there is to go on — which is safe, because the
        // installer's copy is a built shell and a built shell has an extension on everything.
        return { bytes: readFileSync(file), type: contentType(key) };
    }

    private write(pathname: string, bytes: Buffer, type: string): void {
        if (this.development) {
            return;
        }
        const dir = this.cacheDir();
        const key = this.cachePath(pathname);
        if (!dir || !key) {
            return;
        }
        // The shell, under a name that is not the shell's. Every server this app talks to answers an
        // unknown path with `index.html` — that is what a single-page app is (`nginx-client.conf`
        // ends in `try_files $uri $uri/ /index.html`, and Vite does the same in memory) — so a file
        // the shell asked for and the server does not have comes back 200, as HTML. Keeping that
        // would put a copy of the page under the name of a stylesheet or a module, and serve it there
        // long after the real file appeared.
        if (key !== "/index.html" && type.startsWith("text/html")) {
            return;
        }
        const file = join(dir, key.replaceAll("/", sep));
        try {
            // Private to this account, as the rest of what this app keeps under its profile directory is.
            mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
            writeFileSync(file, bytes);
            const known = this.types(dir);
            if (known[key] !== type) {
                known[key] = type;
                writeFileSync(join(dir, typeIndexName), JSON.stringify(known));
            }
        } catch (error) {
            this.options.log.warn({ err: error, pathname }, "could not cache a shell file");
        }
    }

    /**
     * Path to content type, for the cache.
     *
     * A file on disk has lost the header it arrived with, and the header is the only thing that knows
     * what `/@vite/client` is. Kept as one small index beside the files rather than as a sidecar each,
     * and read through a per-instance memo because it is consulted once per request.
     */
    private types(dir: string): Record<string, string> {
        const cached = this.typeIndex.get(dir);
        if (cached) {
            return cached;
        }
        let parsed: Record<string, string>;
        try {
            parsed = JSON.parse(readFileSync(join(dir, typeIndexName), "utf8")) as Record<string, string>;
        } catch {
            parsed = {};
        }
        this.typeIndex.set(dir, parsed);
        return parsed;
    }

    /** The build this cache was filled from, or nothing when it has never been told. */
    private stamp(): string | undefined {
        const dir = this.cacheDir();
        if (!dir) {
            return undefined;
        }
        try {
            return (JSON.parse(readFileSync(join(dir, stampName), "utf8")) as { build?: string }).build;
        } catch {
            return undefined;
        }
    }

    private rememberStamp(build: string): void {
        const dir = this.cacheDir();
        if (!dir) {
            return;
        }
        try {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            writeFileSync(join(dir, stampName), JSON.stringify({ build }));
        } catch (error) {
            this.options.log.warn({ err: error }, "could not record which shell build the cache holds");
        }
    }

    /**
     * Throws away every cached file whose name is not its identity, keeping `/assets/`.
     *
     * The hashed ones cannot have changed — that is what a content hash is — so they are left, both
     * because re-downloading them would be pointless and because a cache that is emptied on every
     * deploy is a cache that is empty on the one launch where the server then goes away. What is
     * dropped is the handful that a new build can change silently: the index, `theme.js`, an icon.
     */
    private dropMutable(): void {
        const dir = this.cacheDir();
        if (!dir || !existsSync(dir)) {
            return;
        }
        const known = this.types(dir);
        let dropped = 0;
        for (const entry of readdirSync(dir)) {
            if (entry === typeIndexName || entry === stampName || statSync(join(dir, entry)).isDirectory()) {
                continue;
            }
            try {
                rmSync(join(dir, entry));
                delete known[`/${entry}`];
                dropped += 1;
            } catch (error) {
                this.options.log.warn({ err: error, entry }, "could not drop a cached shell file");
            }
        }
        if (dropped > 0) {
            try {
                writeFileSync(join(dir, typeIndexName), JSON.stringify(known));
            } catch {
                // The index is a convenience: a type it no longer knows is guessed from the name.
            }
            this.options.log.info({ dropped }, "the shell build moved; dropped what its name cannot vouch for");
        }
    }

    private async fetchText(url: URL, timeoutMs: number): Promise<string | undefined> {
        const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        return response.ok ? response.text() : undefined;
    }

    /** Whether {@link refresh} has run. The window waits for it so the first paint is the right shell. */
    get ready(): boolean {
        return this.checked;
    }
}

const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".wasm": "application/wasm",
    ".map": "application/json; charset=utf-8"
};

function contentType(pathname: string): string {
    return types[extname(pathname).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Whether a name is one Vite content-hashed, and therefore one the cache may answer without asking.
 *
 * The directory is the whole test: everything the build emits lands in `/assets/` with a hash in its
 * name, and nothing else does.
 */
function contentHashed(wanted: string): boolean {
    return wanted.startsWith("/assets/");
}

/**
 * Whether an `index.html` came from a development server.
 *
 * Vite injects its own client into every page it serves and a build never contains it, so the tag is
 * both the marker and the reason: a page that loads `/@vite/client` needs the module graph behind it.
 */
function isDevelopmentShell(html: string): boolean {
    return html.includes("/@vite/client");
}

/**
 * The contract a server declares, or zero when it declares none.
 *
 * **A body that is not JSON is not a refusal.** A development server answers every path it does not
 * have with the shell, so `/native-contract.json` comes back as `<!doctype html>` — which used to
 * throw out of `JSON.parse` and abandon the whole refresh, leaving the app on whatever shell it had
 * cached and never picking up another one.
 */
/**
 * The build the server names, or nothing when it names none.
 *
 * Absent is the answer from a development server (which does not serve this file at all) and from a
 * deployment older than the stamp. Both are read as "cannot say", never as a build called nothing —
 * a stamp of `undefined` matching a cache of `undefined` would certify every stale copy there is.
 */
function declaredBuild(body: string | undefined): string | undefined {
    if (!body) {
        return undefined;
    }
    try {
        const declared = (JSON.parse(body) as { build?: unknown }).build;
        return typeof declared === "string" && declared.length > 0 ? declared : undefined;
    } catch {
        return undefined;
    }
}

function declaredContract(body: string | undefined): number {
    if (!body) {
        return 0;
    }
    try {
        const declared = (JSON.parse(body) as { contract?: unknown }).contract;
        return typeof declared === "number" ? declared : 0;
    } catch {
        return 0;
    }
}

/**
 * The path a shell request names, keeping the query and refusing anything that climbs out.
 *
 * **URL paths are POSIX on every platform**, so this is `posix.normalize` and never the platform's
 * own. On Windows `normalize("/")` is `"\\"`, which is not `"/"`: the request for the shell itself
 * resolved to a backslash, joined onto the cache directory as the directory itself, passed the
 * `existsSync` in front of it and was read — `EISDIR: illegal operation on a directory, read`, and a
 * window with nothing in it, on exactly the launch where the cache was the only source left. Every
 * other path survived by accident, because `join` on Windows accepts backslashes, while each
 * comparison against `"/index.html"` in this file quietly failed.
 */
export function shellRequestPath(pathname: string): string {
    const [path = "/", query] = pathname.split("?");
    const clean = posix.normalize(path);
    if (clean === "/" || clean === "" || clean === "." || clean.includes("..")) {
        return "/index.html";
    }
    return query === undefined ? clean : `${clean}?${query}`;
}

/** Whether a path is a file that can be read — a directory of the cache, such as `assets/`, is not. */
function isFile(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}
