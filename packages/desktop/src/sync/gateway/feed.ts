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
