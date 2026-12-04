import { url } from "@note/protocol";
import type { Logger } from "../logger.js";
import type { Session } from "../session.js";
import type { Outbox, OutboxItem } from "../store/outbox.js";
import type { LocalStore } from "../store/store.js";
import { isStoredBody } from "../store/uploads.js";
import type { UpstreamCaller } from "./upstream-calls.js";

/**
 * Sends what the outbox is holding, once there is somewhere to send it (ADR 0042).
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
    /**
     * The app's socket (ADR 0138). A queued container operation — a container made offline, a send —
     * is delivered on it like any other; a queued file's bytes are not one, and go over `fetch`.
     */
    upstream?: UpstreamCaller;
    /** Where the access token comes from: the socket's hello is the only place one appears. */
    token: () => string | undefined;
    /** Told when something has been sent or has failed, so the window can be updated. */
    onChange?: () => void;
    /**
     * The local copy, so a send that succeeded does not leave a stale answer behind it — and where a
     * queued file's bytes are kept (ADR 0227), since a call whose body is a file is queued without it.
     */
    store?: LocalStore;
    /** Told what the platform answered for a call that was delivered, for the few that care. */
    delivered?: (item: OutboxItem, answer: unknown) => void;
}

/**
 * How long a delivery may take: thirty seconds for a call, and for a file as long as it would take at
 * a slow 50 kB/s on top of that.
 *
 * One number for everything was right while everything was a few kilobytes of JSON. A file is not:
 * at thirty seconds flat a photo on a poor connection would time out, be tried again from its first
 * byte, time out again, and stand at the front of the queue for ever with everything behind it.
 */
function deadlineFor(bytes: number): number {
    return 30_000 + Math.ceil(bytes / 50);
}

/** What goes on the wire for one item: its body, if it has one, and that body's content type. */
interface Outgoing {
    body?: Uint8Array<ArrayBuffer> | string;
    contentType?: string;
}

/** Delivers what the outbox is holding, in order, once there is a server. See the module comment. */
export class Courier {
    private timer: ReturnType<typeof setInterval> | undefined;
    /** The pass under way, if one is. */
    private running: Promise<boolean> | undefined;
    /** The one pass queued behind it, which every caller who arrived meanwhile shares. */
    private next: Promise<boolean> | undefined;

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
     * Tries everything waiting, oldest first, stopping at the first one that cannot leave — and
     * answers whether it got to the end.
     *
     * Stopping matters: the queue is ordered per container, and pressing on past an item that could
     * not be sent would post the second reply to a conversation before the first.
     *
     * **A call made while a pass is under way gets the next one**, rather than nothing. It used to
     * return at once, which was fine for a timer and wrong for anybody waiting on the answer: a file
     * queued a moment after a pass started is not in that pass's list, and a send waiting for that
     * file (`LocalUploads.deliver`) would have been told the queue was done with it. One pass at most
     * waits behind the running one, and everyone who asks meanwhile shares it.
     */
    drain(): Promise<boolean> {
        if (this.next) {
            return this.next;
        }
        if (this.running) {
            this.next = this.running.then(() => {
                this.next = undefined;
                return this.drain();
            });
            return this.next;
        }
        this.running = this.pass().finally(() => {
            this.running = undefined;
        });
        return this.running;
    }

    private async pass(): Promise<boolean> {
        const token = this.options.token();
        // Whichever server is configured **now**, which is why a change of server empties the queue
        // rather than leaving it to be posted somewhere it was never meant for (`main.ts`, configure).
        const server = this.options.session.serverUrl();
        if (!token || !server) {
            return false;
        }
        for (const item of this.options.outbox.pending()) {
            const outcome = await this.send(server, token, item);
            if (outcome === "wait") {
                return false;
            }
        }
        return true;
    }

    /**
     * What goes on the wire for an item: its JSON, or — for a file (ADR 0227) — the bytes the copy is
     * keeping for it. `undefined` when those bytes are gone, which is a failure and not a wait: the
     * copy was cleared, and no amount of retrying brings a file back.
     */
    private async bodyOf(item: OutboxItem): Promise<Outgoing | undefined> {
        if (isStoredBody(item.payload)) {
            const held = await this.options.store?.getAsync(item.payload.storedBody, { touch: false });
            return held ? { body: new Uint8Array(held.body), contentType: item.payload.contentType } : undefined;
        }
        // **Only when there is a body.** Fastify refuses a request that declares JSON and sends nothing
        // — "Body cannot be empty when content-type is set to 'application/json'" — so a bodiless item
        // (a queued delete) would be rejected 400 for a reason that has nothing to do with what it was
        // asking for, and a 4xx is where the courier stops trying.
        return item.payload === null ? {} : { body: JSON.stringify(item.payload), contentType: "application/json" };
    }

    private async send(server: string, token: string, item: OutboxItem): Promise<"sent" | "failed" | "wait"> {
        this.options.outbox.attempted(item.id);
        const outgoing = await this.bodyOf(item);
        if (!outgoing) {
            const message = "The file is no longer on this machine, so it cannot be sent.";
            this.options.outbox.fail(item.id, message);
            this.options.log.warn({ path: item.path }, "a queued file's bytes are gone from the copy");
            this.options.onChange?.();
            return "failed";
        }
        let response: Response;
        try {
            response = await this.transmit(server, token, item, outgoing);
        } catch {
            // Still no network. Nothing is said and nothing is marked: this is the ordinary state of
            // an outbox on a train.
            return "wait";
        }

        if (done(item, response)) {
            // Read before the item goes, for the one kind of call whose answer this machine keeps.
            if (this.options.delivered) {
                const answer: unknown = await response.json().catch((error: unknown) => {
                    // Routine for an answer with no body (a 204, a 409); `delivered` ignores `undefined`.
                    this.options.log.debug(
                        { err: error, path: item.path },
                        "could not read the answer to a queued call"
                    );
                    return undefined;
                });
                this.options.delivered(item, answer);
            }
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

    /**
     * One attempt at an item: over the socket when the upstream caller carries it, by `fetch` when it
     * does not. Throws when the server cannot be reached; any answer at all is returned.
     */
    private async transmit(server: string, token: string, item: OutboxItem, outgoing: Outgoing): Promise<Response> {
        const target = new URL(item.path, server);
        const headers = new Headers({
            authorization: `Bearer ${token}`,
            ...(outgoing.contentType && { "content-type": outgoing.contentType }),
            // The same key on every attempt, which is what makes a replay interrupted halfway
            // a replay rather than a second send.
            "idempotency-key": item.key
        });
        const signal = AbortSignal.timeout(deadlineFor(outgoing.body?.length ?? 0));
        const bytes = typeof outgoing.body === "string" ? new TextEncoder().encode(outgoing.body) : outgoing.body;
        return (
            (await this.options.upstream?.(item.method, target, headers, bytes, signal)) ??
            (await fetch(target, {
                method: item.method,
                headers,
                ...(outgoing.body !== undefined && { body: outgoing.body }),
                signal
            }))
        );
    }
}

/**
 * Whether an answer means the item has done what it was queued to do — which is more than `ok`.
 *
 * A 409 on a create is the row already being there, which is what an interrupted replay looks like:
 * the id was the caller's (ADR 0045), so "already exists" means "done". A 404 on a delete is the
 * same thing from the other side — the container is not there, which is what the delete was for.
 * Usually something else got there first: a RocketChat draft is deleted by its service once the
 * message goes, so a delete queued for it offline arrives to nothing. Until 2026-12-03 that 404 was
 * a refusal, and the item sat in "Waiting to send" as "The server answered 404." with nothing anyone
 * could do about it but press Discard. A 404 can also be a container this account may no longer
 * read; the delete cannot happen then either, and the copy dropped the row when it was queued.
 */
function done(item: OutboxItem, response: Response): boolean {
    return (
        response.ok ||
        (response.status === 409 && item.method === "POST") ||
        (response.status === 404 && item.method === "DELETE")
    );
}

/**
 * The platform's error shape — `{ error: { code, message } }`, `ApiError` in `@note/protocol`, and the
 * same over the socket — or the status when it is not one. Until 2026-12-03 this read `message` at the
 * top level, which the platform never sends, so every refusal read "The server answered 4xx." The flat
 * shape is still read, for an answer that is not the platform's own.
 */
async function describe(response: Response): Promise<string> {
    try {
        const body = (await response.json()) as { error?: { message?: string; code?: string } } & {
            message?: string;
            code?: string;
        };
        const said = body.error ?? body;
        return said.message ?? said.code ?? `The server answered ${response.status}.`;
    } catch {
        return `The server answered ${response.status}.`;
    }
}
