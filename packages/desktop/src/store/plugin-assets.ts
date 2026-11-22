import { url, type PluginBundle } from "@note/protocol";
import type { Logger } from "../logger.js";
import type { WarmedResponse } from "../origin.js";

/**
 * The plugins' own code, copied before anything needs it (ADR 0041, ADR 0102).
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
 * manifest's `assets` is a prefix — so the bundler declares what it emitted and the platform answers
 * with it, at `GET /api/plugins/bundles`.
 *
 * ### It asks what changed, not what it has (ADR 0102)
 *
 * A pass used to read the whole registry and then ask the store, once per file, whether it held that
 * file: about a thousand questions whose answer was yes, every five minutes, to find out that nothing
 * had happened. The route answers a **fingerprint** per plugin instead — over the paths its bundle is
 * made of, which for a content-hashed bundle moves whenever a byte of it does — and this compares
 * fifteen strings with the fifteen it wrote down last time.
 *
 * Three layers, cheapest first:
 *
 * 1. **The registry version has not moved** and the last pass had everything: nothing is asked of
 *    anything, not even the route. The socket is what says the registry moved, so this is free.
 * 2. **It moved**: fifteen fingerprints come back, and the plugins whose fingerprint still matches are
 *    finished with — no file list is even sent for them. A registry that moved because somebody
 *    toggled a setting, or because *one* plugin was rebuilt, now costs one small request instead of a
 *    sweep of every bundle.
 * 3. **A fingerprint that moved**: that plugin's paths come back, and only its files are looked up and
 *    fetched, and only its superseded generation is pruned.
 *
 * `verify` puts all of that aside and checks every file of every plugin. It is what a development
 * build runs, and it is the answer to the one thing fingerprints cannot see: a file that left the
 * copy some way this code does not know about. Nothing evicts plugin assets (`LocalStore.enforce`
 * skips them) and `clear()` takes the watermarks with the files, so in a shipped app that is a
 * belt-and-braces check rather than a mechanism anything depends on.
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
    /**
     * Which of the three layers the pass is in.
     *
     * `state` says how this machine stands; this says what is happening to it, and the two are not
     * the same question. A pass that is `complete` and `asking` is one that has everything and is
     * checking anyway, which is what most passes are — and which used to be indistinguishable from a
     * pass that had stopped.
     */
    phase?: "asking" | "comparing" | "fetching" | "pruning";
    /**
     * The pass's own arithmetic, which is the whole of ADR 0102 made visible: how many bundles it
     * asked about, and how many of them had actually moved. "Checked 15, none had changed" is the
     * sentence that says the cheap path worked.
     */
    checked?: { plugins: number; moved: number };
    /** The plugin whose files are being fetched at this moment, and how far through it is. */
    current?: { id: string; name: string; done: number; total: number };
    /**
     * One row per plugin the registry names: what its bundle is made of, and how much of it is here.
     *
     * The sum of these is `total`/`held`, and a sum is what a bar draws. The rows are what answers
     * "which one is missing" — the question a person asks the moment the bar is not full, and the
     * one a total can never answer.
     */
    bundles?: PluginCopyBundle[];
}

/** One plugin's bundle, as the copy understands it. */
export interface PluginCopyBundle {
    id: string;
    /** The manifest's display name, or the id for a record written before names were kept. */
    name: string;
    files: number;
    held: number;
    declared: boolean;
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
    /**
     * What the server last said the plugin registry is at (`max(updated_at)`, announced on the
     * socket), or nothing when nothing has ever said.
     *
     * The cheapest of the three checks. It moves when — and only when — a plugin is installed,
     * upgraded, enabled or disabled, so a pass whose watermark matches it has nothing to find out and
     * does not go looking: no request at all.
     */
    version(): number | undefined;
    /** Where what the last pass learned is kept, so a launch can skip repeating it. */
    watermark: { read(): string | undefined; write(value: string): void };
    /**
     * Check every file rather than trusting a fingerprint. Off in a shipped app.
     *
     * A development build says yes: a checkout rebuilds its plugins all day, and the point of a
     * development mode is that it is the run where you would rather pay for the certainty. It is also
     * what to reach for when a copy is suspected of having lost something, since a fingerprint is a
     * statement about the *server's* bundle and says nothing about this machine's copy of it.
     */
    verify?(): boolean;
    log: Logger;
}

/**
 * What the last pass learned. Written whether or not it finished, because half of it is still true
 * and is the only thing that can answer "how much of this is here" with no server.
 */
interface Recorded {
    /**
     * The registry version at which every bundle below was complete, and the whole of the cheap
     * check. Absent while anything was missing — a pass that stopped half way has nothing to be
     * settled *at*, and claiming otherwise would leave the rest uncopied for ever.
     */
    version?: number;
    bundles: Record<string, RecordedBundle>;
}

interface RecordedBundle {
    /** What the platform said this bundle was made of, last time it was asked. */
    fingerprint: string;
    /**
     * The plugin's display name, so the panel can name what is missing with no server.
     *
     * Optional because a record written before this existed does not have one, and a watermark is
     * not worth a migration: the id is a serviceable name and the next pass writes the real one.
     */
    name?: string;
    /** How many files that was, and how many of them this machine holds. */
    files: number;
    held: number;
    /** Whether the manifest named its files. See `pluginBundleSchema`. */
    declared: boolean;
}

/** One stale plugin's part of a pass: what it should hold, and what of that is missing now. */
interface BundleWork {
    bundle: PluginBundle;
    files: readonly string[];
    missing: string[];
}

/** What a pass's copying has come to so far, and the reason it stopped early, if it did. */
interface CopyTally {
    bytes: number;
    failed: number;
    stop: string | undefined;
}

/** How many files are fetched at once. The same six the container walk uses, for the same reason. */
const concurrency = 6;

/**
 * Copies the plugins' own code into the store (ADR 0102), so what was copied can be opened with
 * no server, and prunes the generation an upgrade replaced.
 */
export class PluginAssets {
    private progressState: PluginCopyProgress = {
        state: "unknown",
        total: 0,
        held: 0,
        undeclared: 0,
        bytes: 0
    };
    /** The passes in progress, and any follow-up asked for during them. See {@link run}. */
    private current: Promise<void> | undefined;
    /** Asked to run while a pass was running. See {@link run}. */
    private again = false;

    constructor(private readonly options: PluginAssetsOptions) {}

    progress(): PluginCopyProgress {
        return { ...this.progressState };
    }

    /**
     * One pass: ask what the bundles are, work out which have moved, fetch what is missing from
     * those.
     *
     * Cheap when there is nothing to do, which is what makes running it on a timer reasonable.
     *
     * **A run asked for during a pass is queued, once — not refused.** It used to be refused, on the
     * belief that the second would find the first's work already done. It would not: the gateway asks
     * for a run when the registry *moves*, and a registry that moved while a pass was fetching moved
     * after that pass had asked what the bundles are. Refused, the pass finished with the old lists
     * and wrote the new registry version down beside them — so every later pass was "settled", and a
     * plugin rebuilt during a copy never reached this machine until something else about the plugins
     * changed. Several asks during one pass are one follow-up: it reads the registry as it is by then.
     *
     * **And it settles when the copying does**, including that follow-up. It used to resolve at once
     * for a caller who asked mid-pass, so `await run()` meant "finished" only when nothing else had
     * started one first. The gateway starts one on every welcome, so a caller about to go offline —
     * the offline suite's `goOffline` — was told the copy was done while the document plugin's files
     * were still on their way, and opened a document whose code was not on the machine.
     */
    run(): Promise<void> {
        if (this.current) {
            this.again = true;
            return this.current;
        }
        this.current = this.passes();
        return this.current;
    }

    /** Passes until nobody asked for another while the last one ran. */
    private async passes(): Promise<void> {
        try {
            do {
                this.again = false;
                await this.once();
            } while (this.again);
        } finally {
            // Cleared in the same turn as the last `again` was read, so an ask that comes after it
            // starts a pass of its own rather than joining one that has already decided to stop.
            this.current = undefined;
        }
    }

    private async once(): Promise<void> {
        const verify = this.options.verify?.() === true;
        // The cheapest check, and the only one most passes make. A registry that has not moved cannot
        // have changed what the plugins are made of, and the last pass wrote down that it had all of
        // it — so the answer is the one it wrote, and nothing is asked of anything.
        const settled = verify ? undefined : this.settled();
        if (settled) {
            const counts = totals(settled);
            this.progressState = {
                state: "complete",
                ...counts,
                bytes: 0,
                checkedAt: new Date().toISOString(),
                bundles: listing(settled.bundles),
                // Nothing was asked of anything, and that is a fact about this pass rather than an
                // absence of one: the registry is where it was left, so every bundle is accounted for
                // and none of them moved.
                checked: { plugins: Object.keys(settled.bundles).length, moved: 0 }
            };
            return;
        }
        try {
            await this.pass(verify);
        } catch (error) {
            this.options.log.warn({ err: error }, "the plugin copy could not finish");
            this.progressState = {
                ...this.progressState,
                state: "incomplete",
                message: "Something went wrong copying the plugins. It tries again later."
            };
        }
    }

    private async pass(verify: boolean): Promise<void> {
        // The registry version this pass's answers belong to, read **before** it asks anything. Read at
        // the end instead, a version announced mid-pass was recorded as settled beside file lists that
        // predate it, and the next pass skipped the plugin that moved.
        const version = this.options.version();
        const recorded = this.recorded();
        this.progressState = {
            ...this.progressState,
            phase: "asking",
            ...totals(recorded),
            bundles: listing(recorded.bundles)
        };

        // Fingerprints only: no file lists, for any plugin, until one is known to have moved.
        const answer = await this.warm(url("pluginBundles"));
        const bundles = bundlesFrom(answer);
        if (!bundles) {
            this.settleWithoutRegistry(recorded);
            return;
        }

        // A plugin is looked at when what it is made of has moved, when this machine never finished
        // it, or when `verify` says to look at everything regardless.
        const stale = bundles.filter((bundle) => verify || !this.satisfied(bundle, recorded.bundles[bundle.id]));
        const undeclared = bundles.filter((bundle) => !bundle.declared).length;
        const checked = { plugins: bundles.length, moved: stale.length };
        this.progressState = { ...this.progressState, phase: "comparing", checked };

        if (stale.length === 0) {
            this.settleUnchanged(bundles, recorded, version, checked);
            return;
        }

        const detailed = await this.filesFor(stale.map((bundle) => bundle.id));
        if (!detailed) {
            this.settleWithoutFiles(recorded, checked);
            return;
        }

        const kept = keptFor(bundles, recorded);
        // A plugin that was asked about and came back without its paths is one this pass knows
        // nothing new about. It is left out of the record rather than counted, so the next pass asks
        // again — and the pass does not call itself complete on the strength of what it skipped.
        const answered = detailed.length === stale.length;
        // What each stale plugin should hold, and what is missing from it now.
        const work = this.planWork(detailed, kept);

        const tally = await this.copyAll(work, kept, { undeclared, checked });

        this.settleCopied(kept, answered, version, tally, { undeclared, checked });
    }

    /**
     * The pass's end after copying: `kept` recorded, as settled at `version` only when every plugin
     * answered, every file is here and nothing failed or stopped; the progress names what is missing.
     */
    private settleCopied(
        kept: Record<string, RecordedBundle>,
        answered: boolean,
        version: number | undefined,
        tally: CopyTally,
        pass: { undeclared: number; checked: { plugins: number; moved: number } }
    ): void {
        const { bytes, failed, stop } = tally;
        const { undeclared, checked } = pass;
        const complete = answered && Object.values(kept).every((one) => one.held === one.files);
        this.remember({
            version: complete && !stop && failed === 0 ? version : undefined,
            bundles: kept
        });
        this.progressState = {
            state: complete ? "complete" : "incomplete",
            ...totals({ bundles: kept }),
            undeclared,
            bytes,
            checkedAt: new Date().toISOString(),
            bundles: listing(kept),
            checked,
            // Named rather than rounded away: a plugin whose origin is down copies as far as it can,
            // and calling that complete would be a promise this machine cannot keep.
            ...(!complete && {
                message:
                    stop ??
                    `${failed} of ${totals({ bundles: kept }).total} files could not be fetched. It tries again later.`
            })
        };
    }

    /** What each stale plugin should hold and is missing, with its record in `kept` brought up to date. */
    private planWork(detailed: readonly PluginBundle[], kept: Record<string, RecordedBundle>): BundleWork[] {
        return detailed.map((bundle) => {
            const files = bundle.files ?? [];
            const missing = files.filter((path) => !this.options.holds(path));
            kept[bundle.id] = {
                fingerprint: bundle.fingerprint,
                name: bundle.name,
                declared: bundle.declared,
                files: files.length,
                held: files.length - missing.length
            };
            return { bundle, files, missing };
        });
    }

    /** The copying phase of a pass, plugin by plugin, until it is done or a plugin says to stop. */
    private async copyAll(
        work: readonly BundleWork[],
        kept: Record<string, RecordedBundle>,
        pass: { undeclared: number; checked: { plugins: number; moved: number } }
    ): Promise<CopyTally> {
        const { undeclared, checked } = pass;
        this.progressState = {
            state: "copying",
            ...totals({ bundles: kept }),
            undeclared,
            bytes: 0,
            checkedAt: new Date().toISOString(),
            bundles: listing(kept),
            checked,
            phase: "fetching"
        };

        const missingTotal = work.reduce((count, item) => count + item.missing.length, 0);
        if (missingTotal > 0) {
            this.options.log.info(
                { plugins: work.length, missing: missingTotal },
                "copying plugin code for offline use"
            );
        }

        const tally: CopyTally = { bytes: 0, failed: 0, stop: undefined };
        for (const item of work) {
            await this.copyBundle(item, kept, tally);
            if (tally.stop) {
                break;
            }
        }
        return tally;
    }

    /**
     * The pass's end when the registry could not be asked: what the last pass learned, which is
     * complete when everything it knew about is here.
     */
    private settleWithoutRegistry(recorded: Recorded): void {
        // No server, or a route that did not answer. There is still a true answer to "how much of
        // this is here" — what the last pass learned — and a panel that cannot say it is a panel
        // that goes blank exactly when somebody is checking whether they can work.
        const counts = totals(recorded);
        const known = Object.keys(recorded.bundles).length > 0;
        // Everything the last pass knew about is here, so this machine *is* complete — which is
        // the question the panel is asking, and answering "incomplete" because a fetch failed
        // would report a copy that can work offline as one that cannot.
        const whole = known && counts.total > 0 && counts.held === counts.total;
        this.progressState = {
            state: whole ? "complete" : known ? "incomplete" : "unknown",
            ...counts,
            bytes: 0,
            checkedAt: new Date().toISOString(),
            bundles: listing(recorded.bundles),
            ...(!whole && {
                message: known
                    ? "The rest needs the server. It carries on when there is one."
                    : "Waiting until the app has a signed-in window to copy through."
            })
        };
    }

    /** The pass's end when plugins had moved but their file lists could not be asked for: incomplete. */
    private settleWithoutFiles(recorded: Recorded, checked: { plugins: number; moved: number }): void {
        this.progressState = {
            state: "incomplete",
            ...totals(recorded),
            bytes: 0,
            checkedAt: new Date().toISOString(),
            bundles: listing(recorded.bundles),
            checked,
            message: "The rest needs the server. It carries on when there is one."
        };
    }

    /** The pass's end when every fingerprint matched, with the registry version written down. */
    private settleUnchanged(
        bundles: readonly PluginBundle[],
        recorded: Recorded,
        version: number | undefined,
        checked: { plugins: number; moved: number }
    ): void {
        // Every fingerprint matched. Nothing was fetched, nothing was looked up, and the registry
        // version this was true at is written down so the next pass does not even ask this much.
        const kept = keptFor(bundles, recorded);
        this.remember({ version, bundles: kept });
        this.progressState = {
            state: "complete",
            ...totals({ bundles: kept }),
            bytes: 0,
            checkedAt: new Date().toISOString(),
            bundles: listing(kept),
            checked
        };
    }

    /**
     * One plugin's missing files, fetched a few at a time until they are all here or `tally.stop`
     * says why the pass gives up its turn; a plugin that is now whole has its last generation pruned.
     */
    private async copyBundle(
        { bundle, files, missing }: BundleWork,
        kept: Record<string, RecordedBundle>,
        tally: CopyTally
    ): Promise<void> {
        if (missing.length > 0) {
            // Which plugin, by name, and how much of it is left — the answer to "it says copying,
            // copying what?" A pass over fifteen bundles spends minutes here and used to say the
            // same four words throughout.
            this.progressState = {
                ...this.progressState,
                phase: "fetching",
                current: {
                    id: bundle.id,
                    name: bundle.name,
                    done: files.length - missing.length,
                    total: files.length
                }
            };
        }
        for (let at = 0; at < missing.length && !tally.stop; at += concurrency) {
            const chunk = missing.slice(at, at + concurrency);
            const answers = await Promise.all(chunk.map((path) => this.fetch(path)));
            const arrived = answers.filter((one): one is { bytes: number } => typeof one === "object");
            tally.failed += chunk.length - arrived.length;
            tally.bytes += arrived.reduce((total, one) => total + one.bytes, 0);
            kept[bundle.id]!.held += arrived.length;
            if (answers.includes("limited")) {
                /*
                 * The asset route has a budget of its own — address-keyed, because it is
                 * unauthenticated (§2.3) — and a bundle is more files than a page load. Spending
                 * the rest of it on requests that will be refused would take the *shell's* plugin
                 * loading down with it, in the window somebody is using right now.
                 *
                 * So the pass gives up its turn rather than grinding through, and the timer brings
                 * it back a few minutes later to a fresh minute's budget. What it copied stays
                 * copied, so each pass starts further on than the last.
                 */
                tally.stop = "The server's limit for plugin files was reached. It carries on in a few minutes.";
            } else if (arrived.length === 0) {
                // Six in a row and not one arrived: the network went, rather than one file being
                // missing. Being refused another thousand times tells nobody anything.
                tally.stop = "The server stopped answering. It carries on from here when there is one.";
            }
            this.progressState = {
                ...this.progressState,
                ...totals({ bundles: kept }),
                bytes: tally.bytes,
                bundles: listing(kept),
                current: {
                    id: bundle.id,
                    name: bundle.name,
                    done: kept[bundle.id]!.held,
                    total: files.length
                }
            };
        }
        // Per plugin, and only for one that is now whole: its superseded generation is exactly
        // what this pass replaced, and a plugin whose files did not all arrive has an idea of what
        // it wants that is not to be pruned against.
        if (kept[bundle.id]!.held === files.length && bundle.declared) {
            this.progressState = { ...this.progressState, phase: "pruning" };
            this.prune(bundle.id, files);
        }
    }

    /** Whether a bundle needs looking at: same fingerprint, and this machine has all of it. */
    private satisfied(bundle: PluginBundle, recorded: RecordedBundle | undefined): boolean {
        return (
            recorded !== undefined && recorded.fingerprint === bundle.fingerprint && recorded.held === recorded.files
        );
    }

    /** The second ask: the paths, for the plugins that moved and for nothing else. */
    private async filesFor(ids: readonly string[]): Promise<PluginBundle[] | undefined> {
        const answer = await this.warm(url("pluginBundles", { files: ids.join(",") }));
        const bundles = bundlesFrom(answer);
        return bundles?.filter((bundle) => ids.includes(bundle.id) && bundle.files !== undefined);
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
     * Only ever run for a plugin whose files all arrived on this pass and whose manifest named them.
     * A pass that failed part way has an incomplete idea of what it wants, and a plugin that declares
     * nothing has no list to be absent from — in both, "not wanted" would mean "not known about". A
     * plugin that has been disabled or removed keeps its files for the same reason: it is no longer in
     * the registry to declare anything, and its bundle is one upgrade rather than a growing pile.
     */
    private prune(pluginId: string, wanted: readonly string[]): void {
        const keep = new Set(wanted);
        let dropped = 0;
        for (const path of this.options.stored(assetPrefix(pluginId))) {
            if (!keep.has(path)) {
                this.options.forget(path);
                dropped += 1;
            }
        }
        if (dropped > 0) {
            this.options.log.info({ pluginId, dropped }, "the local copy dropped a plugin's superseded files");
        }
    }

    /**
     * What the last complete pass wrote down, when it still stands.
     *
     * It stands while the registry version it names is the one the server is announcing now. Absent
     * on either side means "cannot say" and the pass runs: before a socket has ever connected there
     * is no announced version, and a copy that was thrown away took its watermarks with it.
     */
    private settled(): Recorded | undefined {
        const version = this.options.version();
        if (version === undefined) {
            return undefined;
        }
        const recorded = this.recorded();
        if (recorded.version !== version || Object.keys(recorded.bundles).length === 0) {
            return undefined;
        }
        return Object.values(recorded.bundles).every((one) => one.held === one.files) ? recorded : undefined;
    }

    private recorded(): Recorded {
        const written = this.options.watermark.read();
        if (!written) {
            return { bundles: {} };
        }
        try {
            const parsed = JSON.parse(written) as Partial<Recorded>;
            return { version: parsed.version, bundles: parsed.bundles ?? {} };
        } catch {
            return { bundles: {} };
        }
    }

    private remember(recorded: Recorded): void {
        this.options.watermark.write(JSON.stringify(recorded));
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
}

/** The bundles named by the answer, or nothing when there was not one. */
function bundlesFrom(answer: WarmedResponse | undefined): PluginBundle[] | undefined {
    if (!answer || answer.status !== 200) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(answer.body.toString("utf8")) as unknown;
        return Array.isArray(parsed) ? (parsed as PluginBundle[]) : undefined;
    } catch {
        return undefined;
    }
}

/**
 * What is worth keeping from the last pass, given what the registry says now.
 *
 * A plugin the registry no longer names is dropped from the record — it is not wanted, so it is not
 * counted — while its files stay on disk, which is {@link PluginAssets.prune}'s rule seen from the
 * other side: nothing that is no longer in the registry can say what belongs to it.
 */
function keptFor(bundles: readonly PluginBundle[], recorded: Recorded): Record<string, RecordedBundle> {
    const kept: Record<string, RecordedBundle> = {};
    for (const bundle of bundles) {
        const before = recorded.bundles[bundle.id];
        if (before && before.fingerprint === bundle.fingerprint) {
            kept[bundle.id] = before;
        }
    }
    return kept;
}

/**
 * The rows a panel lists, worst first.
 *
 * A plugin that is missing files is what somebody is looking for, so it sorts above one that is
 * whole; within each, by name, because a list that reorders itself as numbers move is a list nobody
 * can read down.
 */
function listing(bundles: Record<string, RecordedBundle>): PluginCopyBundle[] {
    return Object.entries(bundles)
        .map(([id, one]) => ({
            id,
            name: one.name ?? id,
            files: one.files,
            held: one.held,
            declared: one.declared
        }))
        .sort((a, b) => {
            const missing = b.files - b.held - (a.files - a.held);
            return missing !== 0 ? missing : a.name.localeCompare(b.name);
        });
}

/** The two numbers a panel draws, and the third it says out loud. */
function totals(recorded: Pick<Recorded, "bundles">): { total: number; held: number; undeclared: number } {
    const bundles = Object.values(recorded.bundles);
    return {
        total: bundles.reduce((sum, one) => sum + one.files, 0),
        held: bundles.reduce((sum, one) => sum + one.held, 0),
        undeclared: bundles.filter((one) => !one.declared).length
    };
}

/**
 * Everything one plugin's bundle is stored below, which is what {@link PluginAssets.prune} sweeps.
 *
 * No trailing slash, because the paths the platform hands out carry their own leading one and the two
 * must join into exactly the string that was stored — a prefix that does not match what is stored is
 * a prune that finds nothing and a re-fetch of every file. The `/` before `assets` is what keeps one
 * plugin from matching another whose id it is a prefix of.
 */
function assetPrefix(pluginId: string): string {
    return `/api/plugins/${encodeURIComponent(pluginId)}/assets`;
}
