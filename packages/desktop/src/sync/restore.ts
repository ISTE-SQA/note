import { readFileSync } from "node:fs";
import { url } from "@note/protocol";
import type { Logger } from "../logger.js";
import type { StoredBlob, StoredContainer } from "../store/snapshot.js";

/**
 * Seeding a fresh installation from a local copy (ADR 0045).
 *
 * The server is not coming back. There is a new one, empty, with an admin account on it, and this
 * machine has everything this person could read. What follows is a push, through the **ordinary API**
 * — no direct database access, no special route, the same guard as everything else (CLAUDE.md §4.2).
 *
 * Four decisions carry it:
 *
 * - **Ids are preserved.** Every embed, reference and link in this product *is* an id; a restore that
 *   renumbered would come back as a tree full of broken cards. That is why `POST /api/containers`
 *   learned to take one (ADR 0045).
 * - **A container is restored as what it is, not as a row.** Its `config` goes with it — a wiki's
 *   address, an appointment's start and end, a mirrored page's upstream id — and so does what it
 *   links to and what colour it was. Without that half a restored instance is a tree of names: an
 *   appointment with no date, and a wiki whose next mirror pass makes a second copy of every page
 *   because it cannot recognise the first (ADR 0045). Credentials are **not** in it and never were
 *   (ADR 0010); a password is the one thing a person has to type again.
 * - **Structure first, then documents, then files.** A container has to exist before anything can be
 *   written into it, and a parent has to exist before its children. Once the rows are there, the
 *   documents go up the way every other edit does: this machine is a peer, it subscribes, and the
 *   server is told what it is missing (ADR 0042) — which is why the caller absorbs the snapshot's
 *   documents into that peer first (`Snapshots.absorb`). The bytes of a file have no such path, so
 *   they are uploaded here, through the same two-step upload a browser uses.
 * - **The server's budget is the pace.** Writes are rate-limited per account, and an instance has
 *   more containers than a minute allows; a restore that read a `429` as a failure stopped at the
 *   limit and could never get past it, because a second attempt spent the same budget being told the
 *   first six hundred were already there. So a `429` is waited out and retried, and nothing else in
 *   here decides how fast to go.
 *
 * It is **resumable and idempotent**: a container that is already there is left alone, and a
 * restore that was interrupted is restarted by running it again. Restoring tens of gigabytes over a
 * home connection will be interrupted.
 */

export interface RestoreProgress {
    created: number;
    skipped: number;
    /** Files uploaded — the ones the copy held bytes for. */
    files: number;
    /**
     * How many of the containers pushed were **somebody else's** on the old server.
     *
     * A copy holds what the account could read, which includes what other people shared with it, and
     * ownership follows the tree (ADR 0112) — so those containers are now this person's. That is the
     * right answer when the server is gone and this is the only copy left, and it is not a thing to
     * discover later, so it is counted and said out loud.
     */
    inherited: number;
    failed: { id: string; reason: string }[];
    total: number;
    /** While the server's budget is spent: when it refills, so a panel can count down. */
    waitingUntil?: string;
    /**
     * The container being pushed at this moment, and what is being pushed about it.
     *
     * A restore is one IPC call that runs for an hour against a rate limit, so what a person watching
     * it needs is not only how far along it is but that it is still moving. `files` is the slow half:
     * a container is one small POST, and its attachments are the megabytes.
     */
    current?: { id: string; title?: string; step: "container" | "files" };
}

export interface RestoreOptions {
    /** Where to push. A fresh installation with an account on it and nothing in it. */
    serverUrl: string;
    token: string;
    containers: readonly StoredContainer[];
    /** The files the snapshot holds, if any. See `Snapshots.read`. */
    blobs?: readonly StoredBlob[];
    /** Where a container with no parent in the snapshot goes: the new instance's own root. */
    rootId: string;
    /** Who the copy belonged to on the old server, so {@link RestoreProgress.inherited} can be counted. */
    account?: string | null;
    log: Logger;
    /** Called after each container, so a dialog can show a bar rather than a spinner. */
    onProgress?: (progress: RestoreProgress) => void;
    /** Told about each container that now exists, so its document can be pushed up after. */
    onRestored?: (containerId: string) => void;
    /** Overridable so a test does not spend real minutes proving that it waits. */
    sleep?: (ms: number) => Promise<void>;
}

/** How long to wait when the server says "too many" and does not say for how long. */
const defaultBackoffMs = 60_000;
/** And the ceiling on one wait, so a misread header cannot park a restore for an afternoon. */
const maxBackoffMs = 5 * 60_000;
/** How many times one request may be told "too many" before it is reported as a failure. */
const maxAttempts = 10;

/**
 * Pushes a snapshot's containers, their colours and their files into a server, parents first,
 * waiting out the server's rate limit rather than failing on it (ADR 0045). Answers with what was
 * made, skipped and refused; a container that cannot be made does not stop the rest.
 */
export async function restore(options: RestoreOptions): Promise<RestoreProgress> {
    const { rootId, log } = options;
    const byId = new Map(options.containers.map((container) => [container.id, container]));
    const ordered = order(options.containers, byId);
    const progress: RestoreProgress = {
        created: 0,
        skipped: 0,
        files: 0,
        inherited: 0,
        failed: [],
        total: ordered.length
    };

    const filesFor = new Map<string, StoredBlob[]>();
    for (const blob of options.blobs ?? []) {
        filesFor.set(blob.containerId, [...(filesFor.get(blob.containerId) ?? []), blob]);
    }

    const budget = new Budget(options, (until) => {
        progress.waitingUntil = until;
        options.onProgress?.(progress);
    });

    /**
     * What the new server is known to hold. Seeded with its root, and grown as the push goes.
     *
     * It is what makes a parent that could not be made harmless: its children are filed at the root
     * rather than sent to a parent that is not there, which used to answer `404` and lose the lot. A
     * loop in the copy — two containers each recorded as the other's parent — is the same case, and
     * lands both at the root instead of neither.
     */
    const present = new Set<string>([rootId]);
    const run: RestoreRun = { options, budget, progress, present, filesFor };

    for (const container of ordered) {
        if (container.id === rootId) {
            continue;
        }

        // A parent that is not in the snapshot — because it was somebody else's, or because it was
        // never fetched — means this container has nowhere of its own to go. The new instance's root
        // is where it goes instead, which is a flatter tree than the old one and is not a lost
        // container.
        const parentId = container.parentId && present.has(container.parentId) ? container.parentId : rootId;
        progress.current = { id: container.id, ...(container.title && { title: container.title }), step: "container" };
        options.onProgress?.(progress);

        await restoreOne(container, parentId, run);
    }

    progress.waitingUntil = undefined;
    // Nothing is in flight any more, and a line naming the last container pushed would read as one
    // that is still being pushed.
    progress.current = undefined;
    log.info(
        {
            created: progress.created,
            skipped: progress.skipped,
            files: progress.files,
            inherited: progress.inherited,
            failed: progress.failed.length
        },
        "restored a copy into a server"
    );
    return progress;
}

/** What one restore run carries from container to container. */
interface RestoreRun {
    options: RestoreOptions;
    budget: Budget;
    progress: RestoreProgress;
    /** What the new server is known to hold. See {@link restore}. */
    present: Set<string>;
    filesFor: Map<string, StoredBlob[]>;
}

/**
 * One container: made (or found already there), coloured, announced and given its files, with
 * the progress counted as it goes and reported at the end.
 */
async function restoreOne(container: StoredContainer, parentId: string, run: RestoreRun): Promise<void> {
    const { options, progress, present } = run;
    try {
        const response = await createContainer(container, parentId, run);

        if (response.ok) {
            progress.created += 1;
        } else if (response.status === 409) {
            // Already there: a restore that was interrupted and started again. Its document is
            // still pushed, because "the row exists" says nothing about what is in it.
            progress.skipped += 1;
        } else {
            progress.failed.push({ id: container.id, reason: await refusal(response) });
            options.onProgress?.(progress);
            return;
        }

        present.add(container.id);
        if (options.account && container.ownerId !== null && container.ownerId !== options.account) {
            progress.inherited += 1;
        }
        await restoreColour(container, run);
        options.onRestored?.(container.id);
        await restoreFiles(container, run);
    } catch (error) {
        progress.failed.push({ id: container.id, reason: (error as Error).message });
    }
    options.onProgress?.(progress);
}

/** The create call for one container, as the platform's own route takes it. */
function createContainer(container: StoredContainer, parentId: string, run: RestoreRun): Promise<Response> {
    return run.budget.send(() =>
        fetch(new URL(url("containerCreate"), run.options.serverUrl), {
            method: "POST",
            headers: { authorization: `Bearer ${run.options.token}`, "content-type": "application/json" },
            body: JSON.stringify({
                id: container.id,
                type: container.type,
                parentId,
                title: container.title,
                icon: container.icon,
                config: container.config,
                linkTo: container.linkTo,
                // What the thing is really dated by, put back as it was. A snapshot written
                // before these existed carries neither, and the restored row is dated by the
                // restore — which is what every restore did until now (ADR 0184).
                ...(container.sourceCreatedAt ? { sourceCreatedAt: container.sourceCreatedAt } : {}),
                ...(container.sourceUpdatedAt ? { sourceUpdatedAt: container.sourceUpdatedAt } : {})
            })
        })
    );
}

/** A container's colour, which `create` does not take; a failure is logged, not counted. */
async function restoreColour(container: StoredContainer, run: RestoreRun): Promise<void> {
    // Not part of `create`, and not worth a route of its own: a colour is set on the handful
    // of containers that have one, and a failure to set it is not a container lost.
    if (container.color) {
        const coloured = await run.budget.send(() =>
            fetch(new URL(url("containerUpdate", { id: container.id }), run.options.serverUrl), {
                method: "PATCH",
                headers: { authorization: `Bearer ${run.options.token}`, "content-type": "application/json" },
                body: JSON.stringify({ color: container.color })
            })
        );
        if (!coloured.ok) {
            run.options.log.warn({ containerId: container.id, status: coloured.status }, "a colour did not restore");
        }
    }
}

/** A container's files, each uploaded on its own so one that fails does not lose the rest. */
async function restoreFiles(container: StoredContainer, run: RestoreRun): Promise<void> {
    const files = run.filesFor.get(container.id) ?? [];
    if (files.length > 0) {
        run.progress.current = {
            id: container.id,
            ...(container.title && { title: container.title }),
            step: "files"
        };
        run.options.onProgress?.(run.progress);
    }
    for (const blob of files) {
        try {
            await upload(blob, run.options, run.budget);
            run.progress.files += 1;
        } catch (error) {
            run.progress.failed.push({
                id: container.id,
                reason: `A file could not be restored: ${(error as Error).message}`
            });
        }
    }
}

/**
 * The two-step upload a browser makes, with the bytes from the snapshot (ADR 0045).
 *
 * Every ticket names somewhere to send the bytes, including for a digest the instance already holds:
 * a reference is recorded on the strength of the bytes, which have to arrive and be compared, and
 * not on the strength of the hash. This used to check for a ticket without one and count it as
 * nothing sent — the answer the platform gave before that rule, and dead on both sides of the wire
 * since (ADR 0130).
 *
 * `role` is `content`, because a listing does not say what role a blob was referenced in and content
 * is what every one of them the copy can see is. An export is the one other role, and exports are not
 * in a copy: they are made on demand and belong to the job that asked.
 */
async function upload(blob: StoredBlob, options: RestoreOptions, budget: Budget): Promise<void> {
    const bytes = readFileSync(blob.file);
    const ticket = await budget.send(() =>
        fetch(new URL(url("blobCreate"), options.serverUrl), {
            method: "POST",
            headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
            body: JSON.stringify({
                containerId: blob.containerId,
                sha256: blob.sha256,
                size: blob.size,
                contentType: blob.contentType,
                role: "content",
                safety: blob.safety === "unsafe" ? "unsafe" : "safe"
            })
        })
    );
    if (!ticket.ok) {
        throw new Error(await refusal(ticket));
    }
    const answer = (await ticket.json()) as {
        upload: { url: string; method: string; headers: Record<string, string> };
    };
    const target = new URL(answer.upload.url, options.serverUrl);
    // The container is named on the PUT as well: the bytes are checked against the ticket that
    // claimed them, and the guard needs to know through which container they are being written.
    target.searchParams.set("containerId", blob.containerId);
    const sent = await budget.send(() =>
        fetch(target, {
            method: answer.upload.method,
            headers: { ...answer.upload.headers, authorization: `Bearer ${options.token}` },
            body: new Uint8Array(bytes)
        })
    );
    if (!sent.ok) {
        throw new Error(await refusal(sent));
    }
}

/**
 * What the server said, rather than only what it answered.
 *
 * A restore that fails on a container fails for a reason the person can act on — "A Wiki page cannot
 * be put inside a Directory", "A link needs something to point at" — and a status code on its own
 * costs them the round of guessing that message would have saved.
 */
async function refusal(response: Response): Promise<string> {
    try {
        const body = (await response.json()) as { error?: { message?: string } };
        if (typeof body.error?.message === "string" && body.error.message.length > 0) {
            return `${body.error.message} (${response.status})`;
        }
    } catch {
        // Not a JSON error body. The status is what there is to say.
    }
    return `The server answered ${response.status}.`;
}

/**
 * The pace, which is the server's and not this file's (ADR 0045).
 *
 * `API_RATE_LIMIT` is a per-account budget for writes — six hundred a minute by default — and a
 * restore of anything real is larger than that. Every response says what is left and when the window
 * turns over, so this waits when there is nothing left and retries what was refused. Waiting is the
 * whole mechanism: there is no queue, no reordering, and a restore that takes eleven minutes for
 * seven thousand containers is a restore that finishes.
 */
class Budget {
    private resetAt: number | undefined;
    private remaining: number | undefined;
    private readonly sleep: (ms: number) => Promise<void>;

    constructor(
        private readonly options: RestoreOptions,
        private readonly onWait: (until: string | undefined) => void
    ) {
        // **Not `unref`'d**, unlike the walk's. A background copy must not hold an application open at
        // quit; a restore is the thing the person is standing there waiting for, and a timer that
        // does not hold the process is a push that stops in the middle of a window and says nothing.
        // Outside Electron — a script, a test, a CLI — that is exactly what happened.
        this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }

    async send(request: () => Promise<Response>): Promise<Response> {
        for (let attempt = 0; ; attempt += 1) {
            // A request the server has already said there is no room for is not made: it would be
            // refused, and being refused is the expensive way to find out something already known.
            if (this.remaining !== undefined && this.remaining <= 0) {
                await this.wait(this.untilReset());
            }
            const response = await request();
            this.read(response);
            if (response.status !== 429 || attempt >= maxAttempts) {
                return response;
            }
            await this.wait(this.retryAfter(response) ?? this.untilReset());
        }
    }

    private read(response: Response): void {
        this.remaining = number(response, "x-ratelimit-remaining");
        const reset = number(response, "x-ratelimit-reset");
        this.resetAt = reset === undefined ? undefined : Date.now() + reset * 1000;
    }

    private retryAfter(response: Response): number | undefined {
        const seconds = number(response, "retry-after");
        return seconds === undefined ? undefined : seconds * 1000;
    }

    private untilReset(): number {
        if (this.resetAt === undefined) {
            return defaultBackoffMs;
        }
        return Math.max(0, this.resetAt - Date.now());
    }

    private async wait(ms: number): Promise<void> {
        // A second on top, because a window that turns over "in 0 seconds" turns over during the next
        // round trip, and asking again a moment early costs another whole window.
        const delay = Math.min(maxBackoffMs, ms + 1000);
        this.onWait(new Date(Date.now() + delay).toISOString());
        await this.sleep(delay);
        this.onWait(undefined);
        this.remaining = undefined;
    }
}

/**
 * A header as a number, and **absent as absent**.
 *
 * `Number(null)` is `0`, which is the wrong answer twice over: a response with no `retry-after` reads
 * as "try again immediately", and one with no `x-ratelimit-remaining` — a route that does not set
 * them, or a proxy that strips them — reads as "there is no budget left" and parks the next request
 * for a whole window. Both were live until this said so.
 */
function number(response: Response, header: string): number | undefined {
    const raw = response.headers.get(header);
    if (raw === null || raw.trim() === "") {
        return undefined;
    }
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Parents before children, a link's target before the link, and a cycle broken rather than followed.
 *
 * The snapshot is a set of rows harvested from cached answers, so it is not guaranteed to be a tree —
 * a container whose parent was never seen is normal, and a loop is not impossible if two answers
 * disagreed. Both are handled by giving up on the chain rather than by recursing into it, and what
 * the order cannot fix the restore's own "was this parent actually made" check does.
 */
function order(containers: readonly StoredContainer[], byId: Map<string, StoredContainer>): StoredContainer[] {
    const done = new Set<string>();
    const result: StoredContainer[] = [];

    const visit = (container: StoredContainer, seen: Set<string>): void => {
        if (done.has(container.id) || seen.has(container.id)) {
            return;
        }
        seen.add(container.id);
        const parent = container.parentId === null ? undefined : byId.get(container.parentId);
        if (parent) {
            visit(parent, seen);
        }
        // A link is refused unless what it points at is readable, so the target is made first. It is
        // usually somewhere else entirely in the tree, which is why this is a second edge rather than
        // a special case of the first.
        const target = container.linkTo ? byId.get(container.linkTo) : undefined;
        if (target) {
            visit(target, seen);
        }
        if (!done.has(container.id)) {
            done.add(container.id);
            result.push(container);
        }
    };

    for (const container of containers) {
        visit(container, new Set());
    }
    return result;
}
