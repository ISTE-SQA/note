import { CONTENTS_LIMIT, containerSchema, url, type Container } from "@note/protocol";
import type { Logger } from "../logger.js";

/**
 * A share changed, and what this copy holds beneath it is read again (ADR 0103).
 *
 * ### The gap
 *
 * `permission` is on every row and belongs to the reader, and the copy answers it offline straight out
 * of the row (`model.ts`: remembering, never deciding). A grant is not a row, so a share given,
 * widened or narrowed moved nothing the copy could hear: the container push re-sends a row only when
 * its `rev` moves. Someone given `edit` on a folder went on seeing it read-only offline, and someone
 * narrowed to `view` went on being offered edits the server would refuse on the way back.
 *
 * ### What the server now says, and why it is enough
 *
 * The platform moves the `rev` of the container the grant is **on** — that one row, not its subtree
 * (the rev trigger moves `updated_at` too, and sharing a home directory must not mark every page in
 * it modified). So the copy is sent that row again, with this reader's new level.
 *
 * One row carries the whole answer because a level is the strongest grant anywhere on the chain above
 * a container: if this reader's level on the granted container did not change, no level beneath it
 * did either; and if it did, the containers beneath it are exactly the ones that may have moved. That
 * is the signal this listens for — a pushed row whose level differs from the one held — and what it
 * does is ask for the rows beneath it again, through the same batched read the shell uses, so every
 * answer goes through the platform's own guard.
 *
 * ### What it forgets, and what it never does
 *
 * **A row the batch leaves out is forgotten** (ADR 0103). It did not use to be: absence was left to
 * the walk's share reconcile, which diffed share ids only, ran only in "Everything" and at most every
 * six hours — so a document moved out of a shared folder, or anything beneath a withdrawn share,
 * stayed readable offline for good. The batch read answers what this reader may read and leaves out
 * the rest without saying why (ADR 0132), so for an id this copy holds, left out *is* the refusal.
 *
 * **Only a successful answer is one.** A request that throws, a `peek` with no server or no bearer,
 * a status other than 200, or a body that does not parse says nothing about who may read what, and
 * forgets nothing: the refresh stops, and the next change, or the next reconnect's sweep, asks again.
 *
 * The same read serves two more callers now. {@link withdraw} is the live half: the server names a
 * container this reader lost to a move or a withdrawn share, and the copy forgets it and asks about
 * everything it held beneath it, because some of that may still be readable through another grant.
 * {@link verify} is the offline half: a revoke made while this machine was not listening is never
 * pushed, so a reconnect asks about every held row this account does not own (`access-sweep.ts`).
 */

export interface PermissionRefreshOptions {
    /** The level held for each of these ids, for the rows held in full. `ContainerModel.permissions`. */
    held(ids: readonly string[]): Promise<Map<string, string | null>>;
    /** A container and everything this copy holds beneath it. `Projection.descendants`. */
    descendants(containerId: string): Promise<string[]>;
    /** A `GET` to the server that keeps nothing. `LocalOrigin.peek`; `undefined` when there is no way to ask. */
    fetch(path: string): Promise<{ status: number; body: Buffer } | undefined>;
    /** Rows written as the server described them. `Projection.apply`. */
    apply(containers: readonly Container[]): Promise<void>;
    /** Drops one container from the copy — its row, bodies, files and document. `forgetContainer` in `main.ts`. */
    forget(containerId: string): void;
    /**
     * Told, once per batch, of the ids that batch left out, after each was forgotten. The windows
     * hear it from here (`SyncGateway.relayUnreadable`): no frame from the server says so, and an open
     * pane drawn from one of them would otherwise go on showing it until a reload.
     */
    forgotten?(containerIds: readonly string[]): void;
    log: Logger;
    /** The first wait before a failed {@link PermissionRefresh.withdraw} read is tried again. Doubles, to {@link retryCeilingMs}. */
    retryMs?: number;
}

/** The first wait before a withdrawal's failed read is asked again. */
const defaultRetryMs = 5_000;

/** The longest wait between two tries, however often the read has failed. */
const retryCeilingMs = 5 * 60_000;

/** Reads a subtree again when a grant above it moved, and drops what is no longer readable (ADR 0103). */
export class PermissionRefresh {
    /** Refreshes run one after another: two grant changes in a row are one subtree read twice, not at once. */
    private running: Promise<void> = Promise.resolve();
    /** Held rows beneath a withdrawn container whose read did not get an answer. See {@link owe}. */
    private readonly owed = new Set<string>();
    private retrying: ReturnType<typeof setTimeout> | undefined;
    private retryWait: number;
    private stopped = false;

    constructor(private readonly options: PermissionRefreshOptions) {
        this.retryWait = options.retryMs ?? defaultRetryMs;
    }

    /** The copy is closing: a read still owed is dropped, and none is tried again. */
    stop(): void {
        this.stopped = true;
        clearTimeout(this.retrying);
        this.retrying = undefined;
    }

    /**
     * Which of these incoming rows carry a level different from the one this copy holds.
     *
     * Asked **before** the rows are written, because afterwards there is nothing left to compare. A row
     * this copy does not hold yet is not a change: it is new, and it arrives with its level.
     */
    async changed(rows: readonly Container[]): Promise<string[]> {
        if (rows.length === 0) {
            return [];
        }
        const held = await this.options.held(rows.map((row) => row.id));
        return rows.filter((row) => held.has(row.id) && held.get(row.id) !== row.permission).map((row) => row.id);
    }

    /** Reads again everything held beneath these containers. Resolves when that refresh has finished. */
    refresh(containerIds: readonly string[]): Promise<void> {
        return this.queue(async () => {
            const ids = await this.beneath(containerIds);
            const answered = await this.read(ids);
            if (ids.length > 0) {
                this.options.log.info(
                    { containers: containerIds.length, beneath: ids.length, answered },
                    "a share changed; read what is beneath it again"
                );
            }
        });
    }

    /**
     * The server says this reader may no longer read these containers (ADR 0103).
     *
     * Each is forgotten now — the server said so, and nothing about it can come back — but only after
     * its subtree has been read out of the copy, because forgetting the row first would cut the parent
     * links the subtree is found by. What was beneath it is then asked about through the batch read,
     * like a level change: kept where the answer carries it, which is a descendant shared in its own
     * right, and forgotten where the answer leaves it out.
     *
     * Most such ids are ones this copy never held, because the server cannot know who held them and
     * tells every reader who cannot read them. Those have no subtree here and cost no request.
     */
    withdraw(containerIds: readonly string[]): Promise<void> {
        const found = (async () => {
            const beneath = await this.beneath(containerIds);
            for (const containerId of containerIds) {
                this.options.forget(containerId);
            }
            return beneath;
        })();
        return this.queue(async () => {
            const ids = await found;
            if (ids.length === 0) {
                return;
            }
            const answered = await this.read(ids);
            this.options.log.info(
                { containers: containerIds.length, beneath: ids.length, answered },
                "a container was taken out of what this account reads; asked again about what was beneath it"
            );
            if (!answered) {
                this.owe(ids);
            }
        });
    }

    /**
     * A withdrawal whose read got no answer, asked again with a backoff (L34 of the 2026-12-14 review).
     *
     * The server pushes a withdrawal once. A read that failed then — a blip, a 429 — was never tried
     * again while the socket stayed up, which on a stable connection is days, and what was beneath the
     * withdrawn container stayed readable in the copy until the next reconnect's sweep. So the ids are
     * kept and asked about again: one timer, five seconds doubling to five minutes, until a read is
     * answered or the copy closes.
     */
    private owe(ids: readonly string[]): void {
        for (const id of ids) {
            this.owed.add(id);
        }
        if (this.retrying !== undefined || this.stopped) {
            return;
        }
        this.retrying = setTimeout(() => {
            this.retrying = undefined;
            const ids = [...this.owed];
            this.owed.clear();
            void this.queue(async () => {
                const answered = await this.read(ids);
                this.retryWait = answered
                    ? (this.options.retryMs ?? defaultRetryMs)
                    : Math.min(this.retryWait * 2, retryCeilingMs);
                if (!answered) {
                    this.owe(ids);
                }
            }).catch((error: unknown) =>
                this.options.log.warn({ err: error }, "could not ask again what was withdrawn")
            );
        }, this.retryWait);
        this.retrying.unref?.();
    }

    /**
     * Asks about exactly these held rows, keeping what comes back and forgetting what is left out.
     *
     * Answers whether every batch was answered, so a caller that runs this on a timer can tell a sweep
     * that happened from one that could not reach the server.
     */
    verify(containerIds: readonly string[]): Promise<boolean> {
        return this.queue(async () => this.read([...new Set(containerIds)]));
    }

    private queue<T>(work: () => Promise<T>): Promise<T> {
        const next = this.running.then(work);
        this.running = next.then(
            () => undefined,
            () => undefined
        );
        return next;
    }

    /** Everything held beneath these containers, not counting the containers themselves. */
    private async beneath(containerIds: readonly string[]): Promise<string[]> {
        const beneath = new Set<string>();
        for (const containerId of containerIds) {
            for (const id of await this.options.descendants(containerId)) {
                beneath.add(id);
            }
        }
        for (const containerId of containerIds) {
            beneath.delete(containerId);
        }
        return [...beneath];
    }

    /**
     * The batched, ACL-filtered read, a hundred at a time. Stops at the first batch that is not a
     * successful answer, having forgotten nothing on its account; answers whether every batch was one.
     */
    private async read(ids: readonly string[]): Promise<boolean> {
        for (let at = 0; at < ids.length; at += CONTENTS_LIMIT) {
            const chunk = ids.slice(at, at + CONTENTS_LIMIT);
            let answer: { status: number; body: Buffer } | undefined;
            try {
                answer = await this.options.fetch(url("containerBatch", { ids: chunk.join(",") }));
            } catch (error) {
                this.options.log.debug({ err: error }, "could not read held containers again");
                return false;
            }
            if (!answer || answer.status !== 200) {
                this.options.log.debug({ status: answer?.status }, "stopped reading held containers again");
                return false;
            }
            let items: unknown[];
            try {
                const parsed = JSON.parse(answer.body.toString("utf8")) as { items?: unknown };
                if (!Array.isArray(parsed.items)) {
                    // A 200 that is not the route's answer — a proxy's page, an older server — is not
                    // a refusal of every id in the batch.
                    return false;
                }
                items = parsed.items;
            } catch {
                return false;
            }
            const rows = items.flatMap((item) => {
                const row = containerSchema.safeParse(item);
                return row.success ? [row.data] : [];
            });
            // Truthiness, as everywhere a pushed row is applied: a row in the trash is not one this
            // copy keeps, and is forgotten like one the answer left out.
            await this.options.apply(rows.filter((row) => !row.deletedAt));
            // What the server answered for, read from the items themselves rather than from what
            // parsed: a row this build cannot parse is still a row this reader may read.
            const kept = new Set(
                items.flatMap((item) => {
                    const each = item as { id?: unknown; deletedAt?: unknown };
                    return typeof each.id === "string" && !each.deletedAt ? [each.id] : [];
                })
            );
            const left = chunk.filter((id) => !kept.has(id));
            for (const id of left) {
                this.options.forget(id);
            }
            if (left.length > 0) {
                this.options.forgotten?.(left);
            }
        }
        return true;
    }
}
