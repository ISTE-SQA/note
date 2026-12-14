import type { ServiceCatchUp } from "@note/protocol";

/**
 * **Where a service's event stream resumes from** after its socket is closed (2026-12-14).
 *
 * The platform tells a service's socket the change feed's settled position in `serviceWelcome` and in
 * every `pong` (ADR 0135 §6): every change past it was either pushed to that socket or is younger
 * than the settle window. So a socket that drops can ask its successor for what happened past the
 * last position it heard (`serviceCatchUp`), and hear it as the `containerChanged` frames it missed.
 *
 * One refinement, for a socket closed with `resync` (4005): the platform's instances lost frames on
 * the bus between them, and the close reason says how many milliseconds ago that may have begun. The
 * last position may already count those changes — the feed settled past them while their frames went
 * nowhere — so the newest position heard at least that long ago is the one to resume from; when none
 * is that old, the oldest remembered.
 *
 * A position stays owed until an answer arrives ({@link answered}), so a reconnect that drops again
 * before the platform answered asks again from the same place on the next socket.
 */

/** How many positions are remembered: one per change, at a ping every 30 s about five hours. */
const positionsKept = 600;

interface Told {
    /** When it was heard, on this process's clock. */
    at: number;
    position: number;
}

/** The positions a service's socket was told, and the catch-up the next socket owes. */
export class FeedPositions {
    private readonly told: Told[] = [];
    private owed: Told | undefined;

    /** A position from `serviceWelcome` or `pong`; nothing (an older platform) is ignored. */
    heard(position: number | undefined, now = Date.now()): void {
        const last = this.told.at(-1);
        if (position === undefined || last?.position === position) {
            return;
        }
        this.told.push({ at: now, position });
        if (this.told.length > positionsKept) {
            this.told.splice(0, this.told.length - positionsKept);
        }
    }

    /**
     * The socket closed. `resyncReason` is the reason of a `resync` close (digits: how many ms ago
     * frames may first have been lost), and undefined for any other: then the last position heard is
     * where the next socket resumes.
     */
    closed(resyncReason?: string, now = Date.now()): void {
        const resume = /^\d+$/.test(resyncReason ?? "")
            ? this.heardBefore(now - Number(resyncReason))
            : this.told.at(-1);
        if (resume && (!this.owed || resume.position < this.owed.position)) {
            this.owed = resume;
        }
    }

    /** What a new socket asks for, once it is welcomed; undefined when nothing is owed. */
    request(now = Date.now()): Pick<ServiceCatchUp, "since" | "ageMs"> | undefined {
        return this.owed
            ? { since: this.owed.position, ageMs: Math.max(0, Math.round(now - this.owed.at)) }
            : undefined;
    }

    /** The platform answered the catch-up: nothing is owed any more. */
    answered(): void {
        this.owed = undefined;
    }

    /** The newest position heard no later than `before`; the oldest remembered when none is that old. */
    private heardBefore(before: number): Told | undefined {
        for (let index = this.told.length - 1; index >= 0; index -= 1) {
            if (this.told[index]!.at <= before) {
                return this.told[index];
            }
        }
        return this.told[0];
    }
}
