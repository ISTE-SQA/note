import type { Logger } from "../logger.js";

/**
 * The walk behind the "Everything" setting (ADR 0041).
 *
 * ADR 0041 decided that the local copy is a cache of what the platform answered, and that
 * "Everything" is therefore **a walk that asks for the same URLs the client would, not a special
 * export**. The setting shipped, the store was built to receive it, `store.ts` referred to this class
 * by name — and the walk itself did not exist, so choosing "Everything" only turned eviction off.
 * Somebody who chose it and waited got nothing, which is what this fixes.
 *
 * ### What it asks for
 *
 * Per container: its row, its children (every page), its §5 text projection, the blobs it references,
 * and its CRDT snapshot — which is not cached but **applied into the local peer**, because that is
 * what makes a document readable offline rather than a row nothing reads. Plus the plugin registry.
 *
 * ### What it will not ask for, and why that is the point
 *
 * **Only reads the platform answers out of what it already holds.** No `mirror`, no `refresh`, no
 * plugin `search`. A MediaWiki site and a RocketChat room are mirrored lazily — the instance holds
 * the pages and the messages somebody has actually read, and the rest is upstream — so a walk that
 * reached for those endpoints would not be copying this instance, it would be *growing* it: pulling
 * somebody's whole wiki into Note as a side effect of a checkbox about disk space, with no budget
 * behind it and no one having asked.
 *
 * The endpoints below are all answered from the platform's own database and object store. The text
 * projection is the only one that reaches a plugin service at all, and `toText` is defined not to
 * fetch — RocketChat's says so in as many words, because "a projection that quietly fetched would be
 * a background job with no budget behind a read". So the copy of a mirrored thing goes exactly as far
 * as the mirror has, and one message no further.
 *
 * ### Rate
 *
 * The server's limit is `API_RATE_LIMIT` a minute (600 by default) keyed by address **and bearer** —
 * and this walk carries the window's own bearer, so it spends from the same bucket the person using
 * the app is spending from. It therefore takes a deliberate minority of it: {@link requestsPerSecond}
 * is four, about 40% of the default budget, leaving the interactive session the rest. A `429` is
 * obeyed rather than retried through — `Retry-After` if the server said one, a minute if it did not.
 *
 * ### Interruptible, and resumed by restarting
 *
 * {@link stop} ends a pass wherever it is, and switching the setting away from "Everything" calls it.
 * There is no serialised frontier to resume from: a pass **skips what the copy already holds and is
 * still fresh**, so starting again costs a walk of the tree rather than the download, and the
 * watermark in the store's `meta` table records when a pass last completed. That is the whole of the
 * resumption story and it is enough, because the expensive half is the bytes and the bytes are kept.
 */

/** What a container's row looks like to this walk. It reads three fields and ignores the rest. */
interface WalkedContainer {
    id: string;
    type: string;
    title?: string;
}

interface ContainerPage {
    items: WalkedContainer[];
    nextCursor: string | null;
}

/** A blob a container references, from `GET /api/containers/:id/blobs`. */
interface BlobRow {
    id: string;
    size?: number;
}

export interface BackfillProgress {
    state: "idle" | "running" | "done" | "stopped" | "failed";
    /** Containers the walk has visited. */
    containers: number;
    /** Requests it has made — a request it skipped because the copy holds it is not one. */
    requests: number;
    /** Paths it skipped because the copy already had them, fresh. */
    skipped: number;
    /** Bytes of blob content fetched in this pass. The rest is small by comparison. */
    bytes: number;
    startedAt?: string;
    finishedAt?: string;
    /** Why it stopped, when it did not finish. */
    message?: string;
}

export interface BackfillOptions {
    /** Fetches one path and keeps it, exactly as a proxied `GET` would. See `LocalOrigin.warm`. */
    warm(path: string): Promise<{ status: number; body: Buffer } | undefined>;
    /** What the copy holds for a path, so the walk can skip fetching what it already has. */
    held(path: string): { body: Buffer; fetchedAt: number } | undefined;
    /** The store's small key/value table, for the watermark. */
    store: { meta(key: string): string | undefined; setMeta(key: string, value: string): void };
    /**
     * The CRDT peer (ADR 0042), if this installation has one.
     *
     * A snapshot is applied into it rather than left in the response cache, because nothing reads
     * that URL: documents reach the shell over the socket, and offline they come from here.
     */
    documents?: { apply(containerId: string, kind: "content" | "tree", payload: Uint8Array): boolean };
    log: Logger;
    /**
     * Told whenever the numbers move, which is on every request. Optional, and deliberately not an
     * IPC push: the settings section reads the same progress off the `note:offline` answer it
     * already calls, so reporting it live would cost a bridge method and therefore a raised
     * `nativeContract` — a new installer for every desktop client — to save a poll while a panel is
     * open. This is what the main process logs the ends of passes with.
     */
    onProgress?: (progress: BackfillProgress) => void;
    /** Overridable so a test does not spend real seconds proving it paced itself. */
    requestsPerSecond?: number;
    sleep?: (ms: number) => Promise<void>;
}

/** The watermark's key in the store's `meta` table. */
export const completedAtKey = "backfill.completedAt";

/**
 * A minority of the server's default budget, so the walk never makes the app it is running inside
 * feel slow. See the note on rate above.
 */
const requestsPerSecond = 4;

/** How long a copy of a path is trusted before a pass fetches it again. */
const freshFor = 24 * 60 * 60 * 1000;

/** What the walk asks for when the server says the bucket is empty and does not say for how long. */
const defaultBackoffMs = 60_000;

export class Backfill {
    private progressState: BackfillProgress = { state: "idle", containers: 0, requests: 0, skipped: 0, bytes: 0 };
    private running = false;
    private cancelled = false;
    private readonly gapMs: number;
    private readonly sleep: (ms: number) => Promise<void>;
    private lastRequestAt = 0;

    constructor(private readonly options: BackfillOptions) {
        this.gapMs = 1000 / (options.requestsPerSecond ?? requestsPerSecond);
        this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()));
    }

    progress(): BackfillProgress {
        return this.progressState;
    }

    /** When a pass last ran to the end, or undefined if one never has. */
    completedAt(): string | undefined {
        return this.options.store.meta(completedAtKey);
    }

    /**
     * Starts a pass, unless one is already running.
     *
     * Returns immediately: this is a background copy, and the caller — the settings handler, or the
     * launch path — has nothing to wait for. Failures land in {@link progress}, which is what the
     * settings section renders, rather than in a rejected promise nobody is holding.
     */
    start(): void {
        if (this.running) {
            return;
        }
        this.running = true;
        this.cancelled = false;
        this.report({
            state: "running",
            containers: 0,
            requests: 0,
            skipped: 0,
            bytes: 0,
            startedAt: new Date().toISOString()
        });
        void this.pass()
            .then(() => {
                if (this.cancelled) {
                    this.report({ ...this.progressState, state: "stopped", finishedAt: new Date().toISOString() });
                    return;
                }
                this.options.store.setMeta(completedAtKey, new Date().toISOString());
                this.report({ ...this.progressState, state: "done", finishedAt: new Date().toISOString() });
                this.options.log.info(
                    { containers: this.progressState.containers, requests: this.progressState.requests },
                    "the local copy finished a pass"
                );
            })
            .catch((error: unknown) => {
                this.options.log.warn({ err: error }, "the local copy could not finish its pass");
                this.report({
                    ...this.progressState,
                    state: "failed",
                    finishedAt: new Date().toISOString(),
                    message: error instanceof Error ? error.message : String(error)
                });
            })
            .finally(() => {
                this.running = false;
            });
    }

    /** Ends the pass wherever it has got to. What it has already copied stays copied. */
    stop(): void {
        this.cancelled = true;
    }

    // --- the walk ---------------------------------------------------------------------------------

    private async pass(): Promise<void> {
        // The registry first: it is one request, it is what the shell asks for on every launch, and
        // the outbox reads `deferrable` out of it when there is no server to ask.
        await this.fetch("/api/plugins");

        const roots = await this.json<WalkedContainer[]>("/api/containers/roots");
        const queue: string[] = (roots ?? []).map((container) => container.id);
        const seen = new Set<string>(queue);

        while (queue.length > 0 && !this.cancelled) {
            const id = queue.shift()!;
            await this.container(id);
            for (const child of await this.children(id)) {
                if (!seen.has(child.id)) {
                    seen.add(child.id);
                    queue.push(child.id);
                }
            }
            this.report({ ...this.progressState, containers: this.progressState.containers + 1 });
        }
    }

    /** Everything about one container except its children, which the caller needs for the queue. */
    private async container(id: string): Promise<void> {
        const encoded = encodeURIComponent(id);
        await this.fetch(`/api/containers/${encoded}`);
        // The §5 projection, which is also what the offline index reads (ADR 0044). It is the one
        // request here a plugin service answers, and `toText` is defined not to fetch upstream.
        await this.fetch(`/api/containers/${encoded}/text`);
        await this.blobs(id);
        await this.document(id);
    }

    private async children(id: string): Promise<WalkedContainer[]> {
        const encoded = encodeURIComponent(id);
        const all: WalkedContainer[] = [];
        let after: string | undefined;
        // Every page, which is the half of "Everything" the cache cannot get by being used: a page
        // nobody has ever scrolled to is a page nothing has ever fetched.
        for (let guard = 0; guard < 1000 && !this.cancelled; guard += 1) {
            const query = after ? `?after=${encodeURIComponent(after)}&limit=200` : "?limit=200";
            const page = await this.json<ContainerPage>(`/api/containers/${encoded}/children${query}`);
            if (!page) {
                return all;
            }
            all.push(...page.items);
            if (!page.nextCursor) {
                return all;
            }
            after = page.nextCursor;
        }
        return all;
    }

    /**
     * The bytes a container references.
     *
     * Asked for by the same URL the shell builds (`lib/blobs.ts`), `containerId` and all: the store
     * is keyed by path *and query*, so a copy fetched under any other URL is a row nothing will read.
     */
    private async blobs(id: string): Promise<void> {
        const encoded = encodeURIComponent(id);
        const rows = await this.json<BlobRow[]>(`/api/containers/${encoded}/blobs`);
        for (const blob of rows ?? []) {
            if (this.cancelled) {
                return;
            }
            const before = this.progressState.bytes;
            const answer = await this.fetch(`/api/blobs/${encodeURIComponent(blob.id)}/content?containerId=${encoded}`);
            if (answer) {
                this.report({ ...this.progressState, bytes: before + answer.body.length });
            }
        }
    }

    /**
     * The container's document, into the peer rather than into the cache.
     *
     * Both kinds are asked for: `content` is what a type's own view renders and `tree` is the
     * hierarchy a directory holds. The route answers with an empty snapshot for a container that has
     * no document of that kind, which is the ordinary case for most of them and costs one small
     * response.
     */
    private async document(id: string): Promise<void> {
        const documents = this.options.documents;
        if (!documents) {
            return;
        }
        for (const kind of ["content", "tree"] as const) {
            if (this.cancelled) {
                return;
            }
            const answer = await this.request(`/api/containers/${encodeURIComponent(id)}/crdt?kind=${kind}`);
            if (!answer || answer.status !== 200) {
                continue;
            }
            try {
                const { snapshot } = JSON.parse(answer.body.toString("utf8")) as { snapshot?: string };
                if (snapshot) {
                    documents.apply(id, kind, Buffer.from(snapshot, "base64"));
                }
            } catch (error) {
                this.options.log.debug({ err: error, id, kind }, "a snapshot could not be applied");
            }
        }
    }

    // --- the plumbing -----------------------------------------------------------------------------

    /** A fetch whose body is parsed, or undefined if there was nothing to parse. */
    private async json<T>(path: string): Promise<T | undefined> {
        const answer = await this.fetch(path);
        if (!answer) {
            return undefined;
        }
        try {
            return JSON.parse(answer.body.toString("utf8")) as T;
        } catch {
            return undefined;
        }
    }

    /**
     * A fetch that skips what the copy already holds — and **answers from it**, rather than
     * answering nothing.
     *
     * The difference is the whole of resumption. A pass that stopped half way left the top of the
     * tree held and fresh, so the next pass skips re-downloading it; if a skip returned nothing, the
     * walk would also lose the child ids in those listings and never reach the part that was never
     * copied. Reading the held body costs one unseal and keeps the walk complete.
     */
    private async fetch(path: string): Promise<{ status: number; body: Buffer } | undefined> {
        const held = this.options.held(path);
        if (held && Date.now() - held.fetchedAt < freshFor) {
            this.report({ ...this.progressState, skipped: this.progressState.skipped + 1 });
            return { status: 200, body: held.body };
        }
        return this.request(path);
    }

    /** A fetch that always goes to the server, paced and backing off when told to. */
    private async request(path: string): Promise<{ status: number; body: Buffer } | undefined> {
        await this.pace();
        const answer = await this.options.warm(path);
        this.report({ ...this.progressState, requests: this.progressState.requests + 1 });
        if (!answer) {
            // No bearer, no server, or the policy turned off underneath us. Not a failure — the next
            // pass will find the door open.
            this.cancelled = true;
            return undefined;
        }
        if (answer.status === 429) {
            const wait = this.retryAfter(answer.body);
            this.options.log.info({ path, wait }, "the local copy is waiting out a rate limit");
            await this.sleep(wait);
            if (this.cancelled) {
                return undefined;
            }
            await this.pace();
            const again = await this.options.warm(path);
            this.report({ ...this.progressState, requests: this.progressState.requests + 1 });
            return again?.status === 200 ? again : undefined;
        }
        // A 403 or a 404 is an ordinary answer to a walk: an ACL that does not reach here, or a
        // container deleted between being listed and being asked for.
        return answer.status === 200 ? answer : undefined;
    }

    /**
     * `Retry-After` is a header and `warm` hands back a body, so this reads what the platform's own
     * error shape carries and falls back to a minute. Waiting too long is polite; waiting too little
     * is another 429.
     */
    private retryAfter(body: Buffer): number {
        try {
            const parsed = JSON.parse(body.toString("utf8")) as { retryAfter?: number; expiresIn?: number };
            const seconds = parsed.retryAfter ?? parsed.expiresIn;
            if (typeof seconds === "number" && seconds > 0 && seconds < 3600) {
                return Math.ceil(seconds * 1000);
            }
        } catch {
            // Not the shape we hoped for, which is fine: the fallback is the point of having one.
        }
        return defaultBackoffMs;
    }

    private async pace(): Promise<void> {
        const wait = this.gapMs - (Date.now() - this.lastRequestAt);
        if (wait > 0) {
            await this.sleep(wait);
        }
        this.lastRequestAt = Date.now();
    }

    private report(progress: BackfillProgress): void {
        this.progressState = progress;
        this.options.onProgress?.(progress);
    }
}
