import { fromEjson, socketUrl, type DdpSocket, type DdpSocketFactory } from "./ddp.js";

/**
 * Listening, for the length of one gesture, for what an app sends this account over the socket
 * (ADR 0231).
 *
 * An app's slash command answers over REST with nothing but `{ success: true }`. What it actually does
 * — open its form — arrives on the account's own stream, `stream-notify-user` / `<uid>/uiInteraction`,
 * as `{ type: "modal.open", triggerId, appId, view }`, carrying back the `triggerId` the client chose
 * when it ran the command. A submit can do the same (the poll app answers "Mixed visibility" with a
 * second form opened that way). And an app that wants to say something only to the person who ran it
 * — "Please enter the number of polls" — sends an ephemeral message on `<uid>/message`.
 *
 * So the service opens a socket of its own for the gesture: signed in with the session every REST call
 * uses, subscribed to those two streams, **ready before** the REST call goes out — an event sent before
 * the subscription is in place is not replayed — and closed when the answer is in. The mirror's
 * long-lived socket (`ddp.ts`) is not borrowed for this: it may be switched off, it may be between
 * reconnects, and a gesture somebody is waiting on should not depend on either.
 */

/** One `uiInteraction` event, as RocketChat sent it. */
export interface SurfaceEvent {
    type: string;
    triggerId: string;
    appId: string;
    view?: unknown;
}

export interface SurfaceListenerOptions {
    url: string;
    session: { userId: string; token: string };
    socket?: DdpSocketFactory;
    /** How long signing in and subscribing may take before the gesture is refused. */
    readyTimeoutMs?: number;
}

/** What {@link onFrame} needs from the `open` it is answering for. */
interface Handshake {
    userId: string;
    token: string;
    send(frame: Record<string, unknown>): void;
    /** Refuses the gesture with this reason, unless it has already settled. */
    fail(why: string): void;
    /** These subscriptions are ready; the listener resolves once all of them are. */
    ready(ids: unknown[]): void;
    /** A stream event, kept for whoever waits for it. */
    take(frame: Record<string, unknown>): void;
}

/**
 * One frame of the gesture's socket: keep-alive, the sign-in and the two subscriptions in turn, then
 * the stream's events.
 */
function onFrame(frame: Record<string, unknown>, h: Handshake): void {
    switch (frame.msg) {
        case "ping":
            h.send(frame.id ? { msg: "pong", id: frame.id } : { msg: "pong" });
            return;
        case "connected":
            h.send({ msg: "method", method: "login", id: "login", params: [{ resume: h.token }] });
            return;
        case "failed":
            h.fail("This RocketChat speaks a realtime protocol this client does not");
            return;
        case "result":
            if (frame.id !== "login") {
                return;
            }
            if (frame.error) {
                h.fail("RocketChat refused the realtime sign-in");
                return;
            }
            h.send({
                msg: "sub",
                id: "ui",
                name: "stream-notify-user",
                params: [`${h.userId}/uiInteraction`, false]
            });
            h.send({
                msg: "sub",
                id: "note",
                name: "stream-notify-user",
                params: [`${h.userId}/message`, false]
            });
            return;
        case "nosub":
            h.fail("RocketChat refused to tell this account about app forms");
            return;
        case "ready":
            h.ready(Array.isArray(frame.subs) ? frame.subs : []);
            return;
        case "changed":
            h.take(frame);
            return;
        default:
            return;
    }
}

/** Hands every frame the socket receives to {@link onFrame}; a message that is not JSON is ignored. */
function listenForFrames(socket: DdpSocket, h: Handshake): void {
    socket.addEventListener("message", ((event: { data: unknown }) => {
        let frame: Record<string, unknown>;
        try {
            frame = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
            return;
        }
        onFrame(frame, h);
    }) as (event: never) => void);
}

/**
 * One gesture's socket: signed in, subscribed to the account's app-interaction and message streams,
 * and holding what arrives on them until it is asked for or closed.
 */
export class SurfaceListener {
    private readonly socket: DdpSocket;
    private readonly events: SurfaceEvent[] = [];
    private readonly notes: { roomId: string; text: string }[] = [];
    private waiters: (() => void)[] = [];
    private closed = false;

    private constructor(socket: DdpSocket) {
        this.socket = socket;
    }

    /** Opens, signs in and subscribes. Resolves once both subscriptions are ready. */
    static open(options: SurfaceListenerOptions): Promise<SurfaceListener> {
        const make = options.socket ?? ((url: string) => new WebSocket(url) as unknown as DdpSocket);
        const socket = make(socketUrl(options.url));
        const listener = new SurfaceListener(socket);
        const { userId, token } = options.session;
        const subs = new Set(["ui", "note"]);
        return new Promise((resolve, reject) => {
            let settled = false;
            const fail = (why: string): void => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    listener.close();
                    reject(new Error(why));
                }
            };
            const timer = setTimeout(
                () => fail("RocketChat did not open its realtime connection in time"),
                options.readyTimeoutMs ?? 10_000
            );
            const send = (frame: Record<string, unknown>): void => socket.send(JSON.stringify(frame));
            socket.addEventListener("open", (() => {
                send({ msg: "connect", version: "1", support: ["1"] });
            }) as (event: never) => void);
            socket.addEventListener("close", (() => {
                listener.closed = true;
                listener.wake();
                fail("RocketChat closed the realtime connection");
            }) as (event: never) => void);
            listenForFrames(socket, {
                userId,
                token,
                send,
                fail,
                ready: (ids) => {
                    for (const id of ids) {
                        subs.delete(String(id));
                    }
                    if (subs.size === 0 && !settled) {
                        settled = true;
                        clearTimeout(timer);
                        resolve(listener);
                    }
                },
                take: (changed) => listener.take(changed)
            });
        });
    }

    /**
     * The surface the app opened for this trigger, waiting up to `ms` for it — or nothing.
     *
     * Events are kept from the moment the socket was ready, so one that arrived before this was asked
     * (the REST call is awaited first, and RocketChat may send the event before it answers) is found.
     */
    async wait(triggerId: string, ms: number): Promise<SurfaceEvent | undefined> {
        const deadline = Date.now() + ms;
        for (;;) {
            const found = this.events.find((event) => event.triggerId === triggerId);
            if (found || this.closed) {
                return found;
            }
            const left = deadline - Date.now();
            if (left <= 0) {
                return undefined;
            }
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, left);
                this.waiters.push(() => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }
    }

    /** What apps said privately to this account about one room while the socket was open. */
    notices(roomId: string): string[] {
        return this.notes.filter((note) => note.roomId === roomId).map((note) => note.text);
    }

    close(): void {
        this.closed = true;
        try {
            this.socket.close();
        } catch {
            // Already gone, which is what this asked for.
        }
        this.wake();
    }

    private wake(): void {
        const waiting = this.waiters;
        this.waiters = [];
        for (const resolve of waiting) {
            resolve();
        }
    }

    private take(frame: Record<string, unknown>): void {
        if (frame.collection !== "stream-notify-user") {
            return;
        }
        const fields = (frame.fields ?? {}) as { eventName?: unknown; args?: unknown[] };
        const name = typeof fields.eventName === "string" ? fields.eventName : "";
        const first = fromEjson(fields.args?.[0]) as Record<string, unknown> | undefined;
        if (!first || typeof first !== "object") {
            return;
        }
        if (name.endsWith("/uiInteraction")) {
            const type = typeof first.type === "string" ? first.type : "";
            const triggerId = typeof first.triggerId === "string" ? first.triggerId : "";
            const appId = typeof first.appId === "string" ? first.appId : "";
            if (type && triggerId) {
                this.events.push({ type, triggerId, appId, ...(first.view !== undefined ? { view: first.view } : {}) });
                this.wake();
            }
            return;
        }
        if (name.endsWith("/message")) {
            const roomId = typeof first.rid === "string" ? first.rid : "";
            const text = typeof first.msg === "string" ? first.msg.trim() : "";
            if (roomId && text) {
                this.notes.push({ roomId, text });
            }
        }
    }
}
