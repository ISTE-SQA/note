import { url } from "@note/protocol";
import type { Logger } from "../logger.js";
import type { WarmedResponse } from "../origin.js";

/**
 * The plugins' own code, copied before anything needs it (ADR 0041, ADR 0105).
 *
 * The local copy is a cache of requests that were actually made, and that model has one hole that
 * matters more than the rest: **a plugin's bundle is loaded lazily, in pieces, by the browser.** The
 * entry chunk arrives when a container of that type is first opened; the rest arrives later, or
 * never — a CodeMirror language mode when somebody writes a code block in Rust, a dialog behind a
 * menu, a font when a diagram uses it. Every one of those is a request the copy has never seen, so
 * with no server the plugin loads as far as it got and then throws, which reads as the container
 * being broken rather than as a file being absent.
 *
 * There is no listing to walk — the platform proxies a plugin's origin one file at a time, and the
 * manifest's `assets` is a prefix — so the bundler declares what it emitted, in `frontend.files`, and
 * this fetches all of it through the ordinary proxy door.
 *
 * ### Why this is not part of the "Everything" walk
 *
 * It runs for **any** setting that keeps anything, including the default. What the two are copying is
 * not the same kind of thing: the walk copies *content*, which is a choice about disk, and this
 * copies the *machinery that draws it*, without which the content that was copied cannot be shown.
 * Somebody on "What you have opened" who opens a document on a train has already said they want that
 * document offline; the document plugin's chunks are part of what that means.
 *
 * It is also small and finite — every first-party plugin together is a few tens of megabytes and
 * about twelve hundred files — where the walk is unbounded. That is what makes doing it in advance,
 * on every setting but "nothing", an honest trade rather than a surprise on somebody's disk.
 */

/** What one plugin's registry row says, of the four fields this reads. */
interface RegistryRow {
    id: string;
    enabled: boolean;
    manifest?: {
        frontend?: {
            entry?: string;
            css?: string[];
            files?: string[];
        };
    };
}

export interface PluginCopyProgress {
    /**
     * `unknown` until a registry has been read at all — which is not `idle`: one means "there is
     * nothing to do", the other means "nobody has looked yet", and a panel that shows the first for
     * the second says the copy is complete when it has not started.
     */
    state: "unknown" | "copying" | "complete" | "incomplete";
    /** Files this machine should hold: every file of every enabled plugin with a frontend. */
    total: number;
    /** How many of them it does hold. */
    held: number;
    /** Plugins whose manifest names no files, so nothing can be promised about them. */
    undeclared: number;
    /** Bytes fetched by the last pass. Zero on a pass that found everything already here. */
    bytes: number;
    checkedAt?: string;
    /** Why it is not complete, when it is not. Never set for `complete`. */
    message?: string;
}

export interface PluginAssetsOptions {
    /** Fetches one path and keeps it, exactly as a proxied `GET` would. See `LocalOrigin.warm`. */
    warm(path: string): Promise<WarmedResponse | undefined>;
    /** Whether the copy already holds a path, without unsealing what it holds. */
    holds(path: string): boolean;
    /** Every path the copy holds below a prefix. See {@link PluginAssets.prune}. */
    stored(prefix: string): string[];
    /** Drops one stored path. See {@link PluginAssets.prune}. */
    forget(path: string): void;
    /** The registry, read from the copy when there is no server to ask. */
    registry(): RegistryRow[] | undefined;
    /**
     * What the server last said the plugin registry is at (`max(updated_at)`, announced on the
     * socket), or nothing when nothing has ever said.
     *
     * This is the whole of the cheap check. It moves when — and only when — a plugin is installed,
     * upgraded, enabled or disabled, so a pass whose watermark matches it has nothing to find out
     * and does not go looking: no request, and no thousand lookups to be told that all thousand
     * files are still where they were put.
     */
    version(): number | undefined;
    /** Where the result of the last complete pass is kept, so a launch can skip repeating it. */
    watermark: { read(): string | undefined; write(value: string): void };
    log: Logger;
}

/** What is written down when a pass finds everything: at *this* registry, *this* was all of it. */
interface Watermark {
    version: number;
    total: number;
    undeclared: number;
}

/** How many files are fetched at once. The same six the container walk uses, for the same reason. */
const concurrency = 6;

export class PluginAssets {
    private progressState: PluginCopyProgress = {
        state: "unknown",
        total: 0,
        held: 0,
        undeclared: 0,
        bytes: 0
    };
    private running = false;

    constructor(private readonly options: PluginAssetsOptions) {}

    progress(): PluginCopyProgress {
        return { ...this.progressState };
    }

    /**
     * One pass: read the registry, work out what is missing, fetch it.
     *
     * Cheap when there is nothing to do — a file the copy holds costs one indexed lookup and no
     * decryption — which is what makes running it on a timer reasonable. Overlapping passes are
     * refused rather than queued: the second would find the first's work already done.
     */
    async run(): Promise<void> {
        if (this.running) {
            return;
        }
        // The cheap check, and the only one most passes make. A registry that has not moved cannot
        // have changed what the plugins are made of, and the last pass already wrote down that it
        // had all of it — so the answer is the one it wrote, and nothing is asked of anything.
        const settled = this.settled();
        if (settled) {
            this.progressState = {
                state: "complete",
                total: settled.total,
                held: settled.total,
                undeclared: settled.undeclared,
                bytes: 0,
                checkedAt: new Date().toISOString()
            };
            return;
        }
        this.running = true;
        try {
            await this.pass();
        } catch (error) {
            this.options.log.warn({ err: error }, "the plugin copy could not finish");
            this.progressState = {
                ...this.progressState,
                state: "incomplete",
                message: "Something went wrong copying the plugins. It tries again later."
            };
        } finally {
            this.running = false;
        }
    }

    private async pass(): Promise<void> {
        // Through `warm`, so the registry this reads is the one the shell reads offline — the outbox
        // takes `deferrable` out of it, and this takes `files`.
        const answer = await this.warm(url("plugins"));
        const online = answer?.status === 200;
        // Failing that, the copy's own. Offline there is nothing to fetch, but there is still a true
        // answer to "how much of this is here", and a panel that cannot say it is a panel that goes
        // blank exactly when somebody is checking whether they can work.
        const rows = this.rowsFrom(answer) ?? this.options.registry();
        if (!rows) {
            this.progressState = {
                ...this.progressState,
                message: "Waiting until the app has a signed-in window to copy through."
            };
            return;
        }

        const { wanted, undeclared, complete } = this.wantedFiles(rows);
        const missing = wanted.filter((path) => !this.options.holds(path));
        const checkedAt = new Date().toISOString();
        this.progressState = {
            state: missing.length === 0 ? "complete" : online ? "copying" : "incomplete",
            total: wanted.length,
            held: wanted.length - missing.length,
            undeclared,
            bytes: 0,
            checkedAt,
            ...(missing.length > 0 &&
                !online && { message: "The rest needs the server. It carries on when there is one." })
        };
        if (missing.length === 0) {
            if (online) {
                this.prune(wanted, complete);
            }
            this.remember(wanted.length, undeclared);
            return;
        }
        if (!online) {
            return;
        }
        this.options.log.info({ missing: missing.length, of: wanted.length }, "copying plugin code for offline use");

        let bytes = 0;
        let failed = 0;
        let stop: string | undefined;
        for (let at = 0; at < missing.length && !stop; at += concurrency) {
            const chunk = missing.slice(at, at + concurrency);
            const answers = await Promise.all(chunk.map((path) => this.fetch(path)));
            const arrived = answers.filter((answer): answer is { bytes: number } => typeof answer === "object");
            failed += chunk.length - arrived.length;
            bytes += arrived.reduce((total, answer) => total + answer.bytes, 0);
            if (answers.includes("limited")) {
                /*
                 * The asset route has a budget of its own — address-keyed, because it is
                 * unauthenticated (§2.3) — and a bundle is more files than a page load. Spending the
                 * rest of it on requests that will be refused would take the *shell's* plugin
                 * loading down with it, in the window somebody is using right now.
                 *
                 * So the pass gives up its turn rather than grinding through, and the timer brings it
                 * back a few minutes later to a fresh minute's budget. What it copied stays copied,
                 * so each pass starts further on than the last.
                 */
                stop = "The server's limit for plugin files was reached. It carries on in a few minutes.";
            } else if (arrived.length === 0) {
                // Six in a row and not one arrived: the network went, rather than one file being
                // missing. Being refused another thousand times tells nobody anything.
                stop = "The server stopped answering. It carries on from here when there is one.";
            }
            this.progressState = {
                ...this.progressState,
                held: this.progressState.held + arrived.length,
                bytes
            };
        }

        if (failed === 0) {
            this.prune(wanted, complete);
            this.remember(wanted.length, undeclared);
        }
        this.progressState = {
            ...this.progressState,
            state: failed === 0 ? "complete" : "incomplete",
            bytes,
            checkedAt: new Date().toISOString(),
            // Named rather than rounded away: a plugin whose origin is down copies as far as it can,
            // and calling that complete would be a promise this machine cannot keep.
            ...(failed > 0 && {
                message:
                    stop ?? `${failed} of ${this.progressState.total} files could not be fetched. It tries again later.`
            })
        };
    }

    /**
     * Every file this machine should hold, and how many plugins would not say.
     *
     * The entry is included even for a plugin that declares nothing, because the entry is the one
     * file the shell asks for by name and having it is the difference between a plugin that half
     * works offline and one that does not appear at all.
     */
    private wantedFiles(rows: RegistryRow[]): { wanted: string[]; undeclared: number; complete: string[] } {
        const wanted = new Set<string>();
        const complete: string[] = [];
        let undeclared = 0;
        for (const row of rows) {
            const frontend = row.enabled ? row.manifest?.frontend : undefined;
            if (!frontend?.entry) {
                continue;
            }
            const declared = [...(frontend.files ?? []), ...(frontend.css ?? [])];
            if (declared.length === 0) {
                // Built before the build declared its files, or built by somebody else. Nothing can
                // be promised about the rest of its bundle, so the count says so out loud.
                undeclared += 1;
            } else {
                // This one's manifest is the whole truth about its bundle, which is the only footing
                // from which {@link prune} may call a file superseded.
                complete.push(row.id);
            }
            for (const file of [frontend.entry, ...declared]) {
                wanted.add(assetPath(row.id, file));
            }
        }
        return { wanted: [...wanted], undeclared, complete };
    }

    /**
     * **The generation before this one, which nothing else will ever remove.**
     *
     * A bundler content-hashes what it emits, so an upgraded plugin does not overwrite its files — it
     * arrives as a hundred and twenty *new* paths beside the hundred and twenty that are now dead.
     * Nothing here used to drop those, and `LocalStore.enforce` is told in as many words to skip
     * plugin assets when it evicts, on the grounds that a bundle is small and finite. One is. Six
     * are not: a copy measured on 2026-09-06 held 226 MB where its account's actual content came to
     * 46 MB, and the difference was five superseded generations of the same fifteen plugins.
     *
     * Only ever run on a pass that reached the server and lost nothing, and only for a plugin whose
     * manifest named its files. Offline the registry is this machine's own stale copy, a pass that
     * failed part way has an incomplete idea of what it wants, and a plugin that declares nothing has
     * no list to be absent from — in all three, "not wanted" would mean "not known about". A plugin
     * that has been disabled or removed keeps its files for the same reason: it is no longer in the
     * registry to declare anything, and its bundle is one upgrade rather than a growing pile.
     */
    private prune(wanted: string[], complete: string[]): void {
        const keep = new Set(wanted);
        let dropped = 0;
        for (const id of complete) {
            for (const path of this.options.stored(assetPrefix(id))) {
                if (!keep.has(path)) {
                    this.options.forget(path);
                    dropped += 1;
                }
            }
        }
        if (dropped > 0) {
            this.options.log.info({ dropped }, "the local copy dropped plugin files the registry no longer names");
        }
    }

    /**
     * What the last complete pass wrote down, when it still stands.
     *
     * It stands while the registry version it names is the one the server is announcing now. Absent
     * on either side means "cannot say" and the pass runs: before a socket has ever connected there
     * is no announced version, and a copy that was thrown away took its watermarks with it.
     */
    private settled(): Watermark | undefined {
        const version = this.options.version();
        if (version === undefined) {
            return undefined;
        }
        const written = this.options.watermark.read();
        if (!written) {
            return undefined;
        }
        try {
            const parsed = JSON.parse(written) as Watermark;
            return parsed.version === version && parsed.total > 0 ? parsed : undefined;
        } catch {
            return undefined;
        }
    }

    /** Writes down that at this registry version, this many files were all of them. */
    private remember(total: number, undeclared: number): void {
        const version = this.options.version();
        if (version === undefined) {
            // Nothing has announced a version, so there is nothing this could be true *at*. The next
            // pass with a socket up writes one.
            return;
        }
        this.options.watermark.write(JSON.stringify({ version, total, undeclared } satisfies Watermark));
    }

    /**
     * Fetches one file: its size, `"limited"` when the server said to slow down, or nothing.
     *
     * A 429 is told apart from a failure because the two deserve different sentences and different
     * behaviour — one is "wait", the other is "this file is not there" — and a panel that calls a
     * rate limit an error is a panel that reports a working system as broken.
     */
    private async fetch(path: string): Promise<{ bytes: number } | "limited" | undefined> {
        const answer = await this.warm(path);
        if (!answer) {
            return undefined;
        }
        if (answer.status === 429) {
            return "limited";
        }
        return answer.status === 200 ? { bytes: answer.body.length } : undefined;
    }

    /**
     * `warm`, with a server that is not there treated as an answer rather than as an exception.
     *
     * The proxy's own `warm` lets a failed connection through, which is right for a caller that has
     * one request to make. This one has a thousand, and a throw out of the first would abandon the
     * pass — including the part of it that has a true answer with no network at all: how much of the
     * plugins' code is already here.
     */
    private async warm(path: string): Promise<WarmedResponse | undefined> {
        try {
            return await this.options.warm(path);
        } catch {
            return undefined;
        }
    }

    private rowsFrom(answer: WarmedResponse | undefined): RegistryRow[] | undefined {
        if (!answer || answer.status !== 200) {
            return undefined;
        }
        try {
            const parsed = JSON.parse(answer.body.toString("utf8")) as unknown;
            return Array.isArray(parsed) ? (parsed as RegistryRow[]) : undefined;
        } catch {
            return undefined;
        }
    }
}

/** `/api/plugins/:id/assets/...`, the one door a plugin's bundle is ever fetched through (§2.3). */
function assetPath(pluginId: string, file: string): string {
    return `${assetPrefix(pluginId)}${file}`;
}

/**
 * Everything one plugin's bundle is stored below, which is what {@link PluginAssets.prune} sweeps.
 *
 * No trailing slash, because a declared file carries its own leading one and the two must join into
 * exactly the string {@link assetPath} has always produced — a prefix that does not match what is
 * stored is a prune that finds nothing and a re-fetch of every file. The `/` before `assets` is what
 * keeps one plugin from matching another whose id it is a prefix of.
 */
function assetPrefix(pluginId: string): string {
    return `/api/plugins/${encodeURIComponent(pluginId)}/assets`;
}
