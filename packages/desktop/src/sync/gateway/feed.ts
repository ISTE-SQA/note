import { launchReadSchema, type LaunchRead, type ReadChanged, type SyncContainers } from "@note/protocol";
import type { Logger } from "../../logger.js";
import type { GatewayOptions } from "../gateway.js";

/**
 * What the windows are told, in the order the copy needs them told (ADR 0135).
 *
 * The copy answers the windows' reads, so a window must not hear of a change before the copy holds
 * it: pushed batches are applied one after another and the frames behind them wait their turn, a
 * frame naming a launch read waits for that read to be refreshed, and a burst of changed documents
 * is one notice. A module of its own because that ordering is one piece of state — the chain of
 * applies — and everything here is about keeping to it.
 */

/**
 * How long a changed document waits before the windows are told, so that a burst is one notice
 * (ADR 0135). Under the server's own settle (400 ms) — a window should not hear later from its own
 * machine than a browser hears from the server.
 */
const noticeAfterMs = 150;
/** Documents per notice, so a first copy's thousands of snapshots are not one enormous frame. */
const noticeBatch = 500;

/** A page of the walk's change feed, as far as the windows need it: the rows, the destroyed, and where it got to. */
export type WalkedPage = Pick<SyncContainers, "rows" | "removed" | "watermark">;

/** The ordered feed from the server, and from this machine's copy, to the windows. */
export class WindowFeed {
    /**
     * The pushed batches, applied **one after another**.
     *
     * They were handed to the copy as they arrived with nothing waiting for the one before, so a burst
     * of frames was a burst of concurrent applies interleaving on PGlite's single connection — and each
     * one writes the push's watermark when it is done. A small batch finishing ahead of a large one in
     * front of it wrote a watermark past rows that were not in yet, which a crash turns into a gap the
     * next connection never asks for.
     */
    private applying: Promise<void> = Promise.resolve();
    /**
     * Content documents that changed on this machine since the windows were last told (ADR 0135).
     * Sent as one frame {@link noticeAfterMs} after the first, so a burst — a first copy's snapshots,
     * somebody typing — is a handful of frames rather than one per update.
     */
    private readonly changedDocuments = new Set<string>();
    private noticeTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(
        private readonly options: Pick<GatewayOptions, "log" | "launchReads">,
        /** Sends a frame to every open window, now. */
        private readonly toWindows: (data: string | Uint8Array, binary?: boolean) => void
    ) {}

    private get log(): Logger {
        return this.options.log;
    }

    /** Drops a notice that has not gone yet. */
    close(): void {
        clearTimeout(this.noticeTimer);
        this.noticeTimer = undefined;
    }

    /** A pushed batch of containers, applied to the copy in order and passed on once it is. */
    containers(batch: SyncContainers, copy: NonNullable<GatewayOptions["containers"]>): void {
        this.applying = this.applying
            .then(() => copy.apply(batch))
            .catch((error: unknown) => {
                this.log.warn({ err: error }, "could not apply a pushed batch of containers");
            });
        /*
         * **Forwarded once it is applied, not before** (ADR 0135).
         *
         * The copy answers a window's reads now, connected or not, so a frame that reached a
         * window ahead of the copy had it re-read the container and get the state from before
         * the change — the race ADR 0103 closed between the row and the nudge, one hop further
         * in. The documents it names are left out: {@link documentChanged} says those, once
         * their updates are here. A frame that named nothing else is not forwarded at all.
         */
        const forwarded = { ...batch, rows: copy.asHeld?.(batch.rows) ?? batch.rows, documents: [] };
        if (
            forwarded.rows.length > 0 ||
            forwarded.removed.length > 0 ||
            (forwarded.unreadable?.length ?? 0) > 0 ||
            !batch.live
        ) {
            this.inOrder(JSON.stringify(forwarded));
        }
    }

    /**
     * **Passes a frame on once the launch reads it names are level in the copy** (ADR 0135), and once
     * the batches ahead of it are applied.
     *
     * The copy answers those reads for the windows now, so a window told first would ask and be
     * given the answer from before the change — the order ADR 0135 set for rows, for these four.
     * Outside {@link applying} on purpose: the refresh is a round trip, and the rows behind this frame
     * have no reason to wait for it.
     */
    onceRefreshed(reads: LaunchRead[], raw: string): void {
        const refreshed = Promise.all(reads.map((read) => this.refreshOrUnmoved(read)));
        void Promise.all([refreshed, this.applying]).then(() => this.toWindows(raw));
    }

    /**
     * **The check on every connection** (ADR 0135): what the launch reads say now, asked as "has this
     * changed?", and a window told of each one that has.
     *
     * Nothing else would tell it. A change made while this machine was away was pushed to nobody,
     * and the copy answers these reads without asking — so without this a workspace saved on the
     * laptop would reach the phone at the next change after it, whenever that was. Conditional, so on
     * the ordinary connection where nothing moved it is four `304`s.
     */
    catchUpOnLaunchReads(): void {
        const launchReads = this.options.launchReads;
        if (!launchReads) {
            return;
        }
        for (const read of launchReadSchema.options) {
            void this.refreshOrUnmoved(read).then((moved) => {
                if (moved) {
                    this.log.info({ read }, "a launch read moved while this machine was away");
                    const frame: ReadChanged = { channel: "notify", type: "readChanged", read };
                    this.inOrder(JSON.stringify(frame));
                }
            });
        }
    }

    /**
     * One launch read refreshed, saying whether it moved; `false` when nothing can refresh it or the
     * refresh threw. `refreshLaunchRead` already answers `false` for a server it could not reach, so a
     * throw is something else and is said.
     */
    private refreshOrUnmoved(read: LaunchRead): Promise<boolean> {
        const launchReads = this.options.launchReads;
        if (!launchReads) {
            return Promise.resolve(false);
        }
        return launchReads.refresh(read).catch((error: unknown) => {
            this.log.warn({ err: error, read }, "could not refresh a launch read");
            return false;
        });
    }

    /**
     * A page of changes this machine copied **without the socket** — the walk's change feed over HTTP
     * — passed on as a catch-up (ADR 0103, 0135). Answers whether there was anything to pass on.
     *
     * The copy already holds the page; this is only the windows hearing of it. Shaped as the push's
     * own catch-up is, with a watermark above zero, because that is what makes a window nudge its
     * plugins for each row and each removal (`catchUpNudges`). No window keeps that number: it is the
     * walk's line, and it only has to say "this is a catch-up". Without the documents, for the reason
     * {@link containers} leaves them out: the walk applies their snapshots through the local peer, and
     * each one that moved is already said by {@link documentChanged}.
     */
    walked(page: WalkedPage, asHeld?: (rows: SyncContainers["rows"]) => SyncContainers["rows"]): boolean {
        if (page.rows.length === 0 && page.removed.length === 0) {
            return false;
        }
        const frame: SyncContainers = {
            channel: "sync",
            type: "containers",
            rows: asHeld?.(page.rows) ?? page.rows,
            removed: [...page.removed],
            documents: [],
            references: [],
            watermark: Math.max(1, page.watermark),
            complete: true
        };
        this.inOrder(JSON.stringify(frame));
        return true;
    }

    /**
     * Containers this copy has just forgotten because the server no longer answers for them to this
     * account (ADR 0103), passed on as the `unreadable` the server would have pushed had it known.
     *
     * A window drops the ids it holds and ignores the rest, so ids it never had cost nothing. Live, so
     * nothing reads a position into it.
     */
    unreadable(ids: readonly string[]): void {
        for (let start = 0; start < ids.length; start += noticeBatch) {
            const frame: SyncContainers = {
                channel: "sync",
                type: "containers",
                rows: [],
                removed: [],
                unreadable: ids.slice(start, start + noticeBatch),
                documents: [],
                references: [],
                watermark: 0,
                complete: true,
                live: true
            };
            this.inOrder(JSON.stringify(frame));
        }
    }

    /** Sends a frame to the windows after every pushed batch ahead of it has been applied. */
    inOrder(data: string | Uint8Array): void {
        this.applying = this.applying.then(() => this.toWindows(data));
    }

    /** Notes that a content document changed here, and arms the notice. See `SyncGateway`'s constructor. */
    documentChanged(containerId: string): void {
        this.changedDocuments.add(containerId);
        this.noticeTimer ??= setTimeout(() => this.sendDocumentNotices(), noticeAfterMs);
        this.noticeTimer.unref?.();
    }

    private sendDocumentNotices(): void {
        this.noticeTimer = undefined;
        const ids = [...this.changedDocuments];
        this.changedDocuments.clear();
        for (let start = 0; start < ids.length; start += noticeBatch) {
            const notice: SyncContainers = {
                channel: "sync",
                type: "containers",
                rows: [],
                removed: [],
                documents: ids
                    .slice(start, start + noticeBatch)
                    .map((containerId) => ({ containerId, kind: "content" })),
                references: [],
                watermark: 0,
                complete: true,
                live: true
            };
            this.inOrder(JSON.stringify(notice));
        }
    }
}
