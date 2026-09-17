import { url } from "@note/protocol";
import type { Logger } from "../logger.js";
import type { Session } from "../session.js";
import type { Outbox, OutboxItem } from "../store/outbox.js";
import type { LocalStore } from "../store/store.js";

/**
 * Sends what the outbox is holding, once there is somewhere to send it (ADR 0043).
 *
 * It runs in the main process, on a timer and on demand, and it is the only thing that ever drains
 * the queue — the window is not involved and does not have to be open. That is the point: somebody
 * presses Send on a train, shuts the lid, and the mail goes when the machine finds a network, whether
 * or not they open the app again first.
 *
 * ### What counts as a failure
 *
 * Only an answer. A network that is not there is a **wait**, not a failure, however many times it has
 * been tried — an item that cannot leave stays `waiting` and says nothing to anybody. A 4xx from the
 * platform is the server refusing, which it will go on doing, so that stops and is shown. A 5xx is
 * tried again: the platform being briefly unwell is not the same as it saying no.
 */

/** How often to look, when there is anything to look for. */
const sweepMs = 15_000;

export interface CourierOptions {
    session: Session;
    outbox: Outbox;
    log: Logger;
    /** Where the access token comes from: the socket's hello is the only place one appears. */
    token: () => string | undefined;
    /** Told when something has been sent or has failed, so the window can be updated. */
    onChange?: () => void;
    /** The local copy, so a send that succeeded does not leave a stale answer behind it. */
    store?: LocalStore;
}

export class Courier {
    private timer: ReturnType<typeof setInterval> | undefined;
    private draining = false;

    constructor(private readonly options: CourierOptions) {}

    start(): void {
        this.timer ??= setInterval(() => void this.drain(), sweepMs);
        this.timer.unref?.();
    }

    stop(): void {
        clearInterval(this.timer);
        this.timer = undefined;
    }

    /**
     * Tries everything waiting, oldest first, stopping at the first one that cannot leave.
     *
     * Stopping matters: the queue is ordered per container, and pressing on past an item that could
     * not be sent would post the second reply to a conversation before the first.
     */
    async drain(): Promise<void> {
        if (this.draining) {
            return;
        }
        const token = this.options.token();
        // Whichever server is configured **now**, which is why a change of server empties the queue
        // rather than leaving it to be posted somewhere it was never meant for (`main.ts`, configure).
        const server = this.options.session.serverUrl();
        if (!token || !server) {
            return;
        }

        this.draining = true;
        try {
            for (const item of this.options.outbox.pending()) {
                const outcome = await this.send(server, token, item);
                if (outcome === "wait") {
                    return;
                }
            }
        } finally {
            this.draining = false;
        }
    }

    private async send(server: string, token: string, item: OutboxItem): Promise<"sent" | "failed" | "wait"> {
        this.options.outbox.attempted(item.id);
        let response: Response;
        try {
            response = await fetch(new URL(item.path, server), {
                method: item.method,
                headers: {
                    authorization: `Bearer ${token}`,
                    // **Only when there is a body.** Fastify refuses a request that declares JSON and
                    // sends nothing — "Body cannot be empty when content-type is set to
                    // 'application/json'" — so a bodiless item (a queued delete) would be rejected
                    // 400 for a reason that has nothing to do with what it was asking for, and a 4xx
                    // is where the courier stops trying.
                    ...(item.payload !== null && { "content-type": "application/json" }),
                    // The same key on every attempt, which is what makes a replay interrupted halfway
                    // a replay rather than a second send.
                    "idempotency-key": item.key
                },
                ...(item.payload !== null && { body: JSON.stringify(item.payload) }),
                signal: AbortSignal.timeout(30_000)
            });
        } catch {
            // Still no network. Nothing is said and nothing is marked: this is the ordinary state of
            // an outbox on a train.
            return "wait";
        }

        if (response.ok || (response.status === 409 && item.method === "POST")) {
            // A 409 on a create is the row already being there, which is what an interrupted replay
            // looks like — the id was the caller's (ADR 0045), so "already exists" means "done".
            this.options.outbox.remove(item.id);
            // Whatever the send changed, the copy's answer for that container is now out of date.
            this.options.store?.forget(url("container", { id: item.containerId }));
            this.options.log.info({ method: item.method, path: item.path }, "did something that was queued");
            this.options.onChange?.();
            return "sent";
        }

        if (response.status >= 500) {
            // The platform is unwell rather than refusing. Left waiting, tried again.
            return "wait";
        }

        const message = await describe(response);
        this.options.outbox.fail(item.id, message);
        this.options.log.warn({ path: item.path, status: response.status, message }, "a queued call was refused");
        this.options.onChange?.();
        return "failed";
    }
}

/** The platform's error shape, or the status when it is not one. */
async function describe(response: Response): Promise<string> {
    try {
        const body = (await response.json()) as { message?: string; code?: string };
        return body.message ?? body.code ?? `The server answered ${response.status}.`;
    } catch {
        return `The server answered ${response.status}.`;
    }
}
