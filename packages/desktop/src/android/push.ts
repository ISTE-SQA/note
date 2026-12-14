import { url as routeUrl, type User } from "@note/protocol";
import type { Logger } from "../logger.js";

/**
 * What a registration is made with, read at the moment it is made: the core's session and socket on
 * the phone (`main.ts`), a fake in the tests.
 */
export interface PushSession {
    server(): string | undefined;
    user(): User | undefined;
    /** An access token for the server, from the socket's last hello. */
    bearer(): string | undefined;
    /** False off the screen on a metered connection nobody allowed (ADR 0211 §6). */
    networkAllowed(): boolean;
}

/** One registration the server answered, and what it takes to undo it. */
interface Registered {
    token: string;
    userId: string;
    server: string;
    deviceId: string;
    /** The token it was made with: the fallback when the socket's is gone by the time of a sign-out. */
    bearer: string;
}

/**
 * This installation's registration for pushed notifications (ADR 0211).
 *
 * Asked again on every welcome from the server: it is cheap, it is what moves a token to whoever is
 * signed in now — and to the session they are signed in on, which the server binds it to (security
 * review 2026-12-14, M8) — and it is how a key the server had to make again reaches the phone. The
 * answer's key goes straight to the app, which keeps it in the keystore and opens pushes with it
 * while this process is not even running.
 *
 * When the session ends ({@link signedOut}) the app is told to forget the key, what it drew and its
 * FCM token, and the device is deleted upstream while the last access token may still be good.
 */
export class PushRegistration {
    token: string | undefined;
    private registered: Registered | undefined;
    private last: { delivering: boolean; error?: string } | undefined;
    private busy = false;
    private saidNoToken = false;
    /** Moved on by every sign-out, so a registration in flight across one is dropped when it lands. */
    private generation = 0;

    constructor(
        private readonly log: Logger,
        private readonly device: string,
        private readonly tell: (message: Record<string, unknown>) => void,
        private readonly session: PushSession
    ) {}

    /** What Settings → Notifications shows: a token, a registration, whether the server delivers. */
    status(): { available: boolean; registered: boolean; delivering: boolean | null; error?: string } {
        return {
            available: this.token !== undefined,
            registered: this.registered !== undefined,
            delivering: this.last?.delivering ?? null,
            ...(this.last?.error && { error: this.last.error })
        };
    }

    /**
     * Where and as whom to register now, or undefined when not now: no token, no network allowed,
     * not signed in yet, a registration already running, or this token already registered for this user.
     */
    private target(): { server: string; user: User; bearer: string } | undefined {
        const server = this.session.server();
        const user = this.session.user();
        const bearer = this.session.bearer();
        if (!this.token) {
            // No FCM token is not a failure of this call: a build without google-services.json has
            // no Firebase, so there is nothing to register (ADR 0211). Said once, not per welcome.
            if (!this.saidNoToken) {
                this.saidNoToken = true;
                this.log.info("not registering for pushed notifications: this build has no Firebase token");
            }
            return undefined;
        }
        if (!this.session.networkAllowed()) {
            // Off the screen on a metered connection: tried again at the next welcome (ADR 0211).
            return undefined;
        }
        if (!server || !user || !bearer || this.busy) {
            this.log.debug(
                { server: Boolean(server), user: Boolean(user), bearer: Boolean(bearer) },
                "not registering for pushed notifications yet"
            );
            return undefined;
        }
        if (this.registered?.token === this.token && this.registered.userId === user.id) {
            // Kept fresh for a sign-out that finds the socket's token already gone (the copy closes first).
            this.registered.bearer = bearer;
            return undefined;
        }
        return { server, user, bearer };
    }

    /** Registers this token for whoever is signed in, unless {@link target} says not now. Never throws. */
    async register(): Promise<void> {
        const target = this.target();
        const token = this.token;
        if (!target || !token) {
            return;
        }
        const { server, user, bearer } = target;
        const generation = this.generation;
        this.busy = true;
        try {
            const response = await fetch(new URL(routeUrl("pushDevicesCreate"), server), {
                method: "POST",
                headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
                body: JSON.stringify({ platform: "android", token, label: this.device }),
                signal: AbortSignal.timeout(15_000)
            });
            if (generation !== this.generation) {
                // Signed out while it was on its way: the key must not reach the app after it was told
                // to forget it. The row the server made is on a family that has ended, which it never
                // pushes to.
                return;
            }
            if (!response.ok) {
                this.refused(response.status);
                return;
            }
            const answer = (await response.json()) as {
                device: { id: string };
                key: { id: string; secret: string };
                delivering: boolean;
            };
            this.registered = { token, userId: user.id, server, deviceId: answer.device.id, bearer };
            this.last = { delivering: answer.delivering };
            this.tell({ type: "push-key", userId: user.id, key: answer.key, delivering: answer.delivering });
            this.log.info({ delivering: answer.delivering }, "registered for pushed notifications");
        } catch (error) {
            this.last = { delivering: false, error: "Could not reach the server." };
            this.log.warn({ err: error }, "could not register for pushed notifications");
        } finally {
            this.busy = false;
        }
    }

    private refused(status: number): void {
        // A server older than push answers 404, which is its way of saying it has none.
        this.last = {
            delivering: false,
            error: status === 404 ? "This server cannot push notifications." : `HTTP ${status}`
        };
        this.log.warn({ status }, "the push registration was refused");
    }

    /**
     * The session ended — a sign-out, or a refresh the server refused (M8). The app is told at once
     * to forget the push key, take down what it drew and drop its FCM token (`push-forget`), whether
     * or not this process registered: the key may be from an earlier one. Then the device is deleted
     * upstream. A current server has already deleted it with the family; this is for one that has
     * not, and for a row from before it bound rows to families. The access token outlives the
     * sign-out by up to its lifetime, which is what makes the call possible at all. Never throws.
     */
    async signedOut(): Promise<void> {
        const held = this.registered;
        this.generation += 1;
        this.registered = undefined;
        this.last = undefined;
        this.tell({ type: "push-forget" });
        if (!held) {
            return;
        }
        const bearer = this.session.bearer() ?? held.bearer;
        try {
            const response = await fetch(new URL(routeUrl("pushDeviceDelete", { id: held.deviceId }), held.server), {
                method: "DELETE",
                headers: { authorization: `Bearer ${bearer}` },
                signal: AbortSignal.timeout(10_000)
            });
            // 404 is the server having done it already; 401 is a token that lapsed first.
            this.log.info({ status: response.status }, "asked the server to forget this device's push registration");
        } catch (error) {
            this.log.warn({ err: error }, "could not ask the server to forget this device's push registration");
        }
    }
}
