import { URL } from "node:url";
import type { OriginOptions } from "../origin.js";

/**
 * Whether the server is there, as far as this proxy can tell (ADR 0002): how long a request is given
 * to begin answering, what a success and a failure each prove, and whether an answer came from the
 * platform at all.
 *
 * A module of its own because it is one small state machine — when the server last answered, when it
 * last could not be reached, when a failure last counted as evidence — that every way of asking the
 * server consults and feeds, and whose rules (a deadline that must not arm itself) are subtle enough
 * to want reading in one place.
 */

/**
 * How long the server has to begin answering before it is treated as not there.
 *
 * Time to first byte, and generous **while there is any reason to think the server is well**: a cold
 * search or a large listing on a loaded server is seconds, and turning a slow answer into "you are
 * offline" is a worse failure than the one this exists for.
 */
export const firstByteMs = 10_000;

/**
 * The same deadline once something with room to succeed has failed to reach the server.
 *
 * Paying ten seconds again for every request after the first is what made this feel broken rather
 * than fixed — "a 20s hang is still a lot", and it was two requests each waiting out the full patient
 * deadline. The generosity is for **doubt**, and once something that waited has come back with
 * nothing there is much less of it: the copy is right there, the answer it gives is the one the window is going to get anyway,
 * and a server that has just come back proves it on the next attempt rather than on this one.
 *
 * Armed by {@link Reachability.impatient}, which is the correction to the first version of this: a
 * deadline that any failure could arm is a deadline that arms itself.
 *
 * Not zero, and not a hard "we are offline, do not try". Every request still goes to the network
 * first, because a reachable server must always be the one that decides.
 */
const firstByteAfterFailureMs = 4_000;

/**
 * And the deadline for a request whose entire purpose is to find out.
 *
 * The shell asks `/api/health` on a timer so that being offline is noticed by somebody who is not
 * clicking on anything. Unauthenticated, tiny, and answered by the platform before it does any work —
 * so its time is the link's, and on a slow link that is seconds: it was two and a half, which called a
 * multi-second round trip offline (2026-11-27). Nobody waits on the probe itself, and one miss alone
 * no longer says offline (`failed`), so it can afford to be patient.
 */
const probeMs = 8_000;
/**
 * And the same probe once it is the *only* thing being waited for.
 *
 * When this proxy believes the server is gone, the probe stops being a smoke alarm and becomes the
 * question "are you back yet" — and a network that has just come back is exactly the one that answers
 * slowly. Calling that offline would leave the app impatient with everything else on the strength of
 * a deadline it set itself, so the direction the probe is asking in changes how long it will wait.
 *
 * Under the shell's own patience for this request (`state/probe.ts`), which has to be the longer of
 * the two: a probe the window abandons is an answer nobody reads.
 */
const probeWhenOfflineMs = 12_000;
/** The probe's path: the one request a window with an invented token still forwards. */
export const probePath = "/api/health";
/** How often a whole answer given with the sync socket down may ask whether the server is back. */
const levelCheckEveryMs = 5_000;

/**
 * And the deadline for asking a plugin's service to do something (`POST /api/plugins/:id/rpc`).
 *
 * The platform does not answer one of these until the service has finished, and a service's work is
 * somebody else's server: a page of a chat room's history is a hundred messages written one by one,
 * behind that chat server's rate limiter. So a healthy server routinely says nothing for longer than
 * {@link firstByteMs}, and treating that silence as absence told somebody reading a slow room that they
 * were offline. Just over the platform's own two-minute wait for a service (`registry.ts`), so that the
 * platform's error is what arrives rather than this proxy's guess.
 */
export const pluginRpcMs = 130_000;
/** The path of a plugin call, which is given {@link pluginRpcMs}. */
export const pluginRpcPath = /^\/api\/plugins\/[^/]+\/rpc$/;

/**
 * The statuses something in between invents when it cannot reach the machine behind it.
 *
 * Narrow on purpose. Every one of these is a status the platform *also* uses, so none of them is
 * evidence on its own — what follows is a look at the body, and the list exists only to keep that
 * look off the ordinary path. A 200, a 404, a 429 are answers nothing but the platform would give to
 * these routes.
 */
const spokenFor = new Set([401, 403, 407, 502, 503, 504, 511]);

/**
 * Whether this answer came from a Note server, judged from the answer alone.
 *
 * There is no header to check — the platform stamps nothing that identifies it, and inferring it from
 * the security headers would be reading a library's defaults as a signature. What it does do, without
 * exception, is answer every failure in one shape: `{"error":{"code":…}}`. A dev tunnel with no
 * machine behind it, a captive portal and a reverse proxy with a dead upstream all answer in their
 * own, and none of them has ever heard of that envelope.
 *
 * Cloned rather than read, so the body is still there for the window when the answer turns out to be
 * genuine. These bodies are one short sentence; nothing here is streamed.
 *
 * Wrong in the safe direction by construction: anything it cannot parse is treated as an impostor,
 * which costs an answer from the local copy instead of an error the window could not have used
 * anyway.
 */
export async function fromThePlatform(upstream: Response): Promise<boolean> {
    if (!spokenFor.has(upstream.status)) {
        return true;
    }
    if (!(upstream.headers.get("content-type") ?? "").includes("json")) {
        return false;
    }
    try {
        const body = (await upstream.clone().json()) as { error?: { code?: unknown } };
        return typeof body?.error?.code === "string";
    } catch {
        return false;
    }
}

/**
 * What this proxy believes about the server, from what its requests found out: answered by every
 * attempt to reach it, and asked by every request how long to wait and how to label an answer.
 */
/** How many missed deadlines in a row make the server count as gone. */
const evidenceAfter = 2;

/** Whether a failure is a deadline that passed, rather than the network or something else saying no. */
function timedOut(why: unknown): boolean {
    if (typeof why !== "object" || why === null) {
        return false;
    }
    const { name, cause } = why as { name?: unknown; cause?: { code?: unknown } };
    // undici's own connect deadline, under `fetch failed`: a TCP or TLS handshake slower than it.
    return name === "AbortError" || name === "TimeoutError" || cause?.code === "UND_ERR_CONNECT_TIMEOUT";
}

export class Reachability {
    /** When the server last answered this proxy, and when it last could not be reached. */
    private reachedAt = 0;
    private failedAt = 0;
    /** The last failure that counts as evidence. See {@link Reachability.impatient}. */
    private gaveUpAt = 0;
    /** Deadlines missed in a row with room to succeed, since the server last answered. */
    private strikes = 0;
    /** When {@link keepTheCopyLevel} last asked. */
    private levelCheckedAt = 0;

    constructor(private readonly options: OriginOptions) {}

    /**
     * How long this particular request may wait for the first byte.
     *
     * Three answers, and the middle one is the fix for "a 20s hang is still a lot": the patient
     * deadline is for doubt, and once an attempt has failed there is little left to doubt.
     */
    deadlineFor(url: URL): number {
        if (url.pathname === probePath) {
            return this.impatient() ? probeWhenOfflineMs : probeMs;
        }
        if (this.impatient()) {
            return firstByteAfterFailureMs;
        }
        return pluginRpcPath.test(url.pathname) ? pluginRpcMs : firstByteMs;
    }

    /**
     * An answer, from anything, is proof that the server is there — and it clears everything.
     *
     * Deliberately not symmetrical with {@link Reachability.failed}: a success settles the question for
     * every request that follows, while only some failures are allowed to settle it the other way.
     */
    reached(): void {
        if (this.impatient()) {
            this.options.log.info("the server answered again; giving it the patient deadline once more");
        }
        this.reachedAt = Date.now();
        this.strikes = 0;
        // The sync socket is the other half of being connected and it cannot learn this for itself:
        // it may be sitting on a thirty-second backoff, or holding one that has silently died. This
        // is the app's own proof, and it is free to pass on.
        this.options.gateway?.serverAnswered?.();
        // And what only a server that answers can do, which with no socket nothing else would start.
        this.options.serverReached?.();
    }

    /**
     * A failure, and whether it is one this proxy is entitled to draw a conclusion from.
     *
     * The deadline the request was given is what decides. A request that waited the **patient**
     * deadline and got nothing has genuinely found something out; a request that was cut off after two
     * seconds has found out almost nothing, and must not be allowed to say so.
     */
    failed(url: URL, deadline: number, why?: unknown): void {
        const now = Date.now();
        // A request cut off at the impatient deadline has found out almost nothing (see above).
        if (url.pathname !== probePath && deadline < firstByteMs) {
            return;
        }
        if (!this.impatient()) {
            this.options.log.info(
                { path: url.pathname, deadline, err: why },
                "nothing came back within the deadline; giving the server less time from now on"
            );
        }
        // Waiting less after one miss is about a person's patience ("a 20s hang is still a lot"), and
        // costs nothing: any answer ends it.
        this.gaveUpAt = now;
        // **Saying offline takes two deadlines in a row, or one plain refusal** (2026-11-27). A missed
        // deadline on a slow link is a slow link; counting the first one marked every answer from the
        // copy offline — a red dot — on a connection that was merely bad. A refused connection, a dead
        // DNS name or an answer from something that is not the server is not slowness: at once.
        this.strikes += timedOut(why) ? 1 : evidenceAfter;
        if (this.strikes >= evidenceAfter) {
            this.failedAt = now;
        }
    }

    /**
     * Whether to stop giving the server the benefit of the doubt.
     *
     * **Not "did the last request fail", which is a latch.** The first version of this was armed by
     * any failure at all — and the impatient deadline is itself a cause of failure, so a server that
     * was reachable but slower than two seconds failed, which armed the two seconds, which failed the
     * next request, and a window could sit there indefinitely refusing to wait long enough for the
     * answer it was asking for. Reachable, showing the copy, never recovering. Reported as a
     * "pseudo-online mode", and the shape of it is a rule that feeds itself.
     *
     * So a failure only counts when the request that had it was given room to succeed: the probe,
     * whose deadline nothing else can shorten, or a request that waited the full patient deadline.
     * Impatience can therefore be *entered* on evidence and can never sustain itself on its own
     * consequences, and any answer at all leaves it — being wrong in that direction costs nobody
     * anything, because the next slow request will arm it again.
     */
    private impatient(): boolean {
        return this.gaveUpAt > this.reachedAt;
    }

    /** Whether the last attempt to reach the server failed. See `LocalOrigin.seemsOffline`. */
    seemsOffline(): boolean {
        return this.failedAt > this.reachedAt;
    }

    /**
     * **The copy answered; make sure it is being kept level** (ADR 0135).
     *
     * A whole answer is only as fresh as the push, and the push flows only while the sync socket is up.
     * That socket reconnects on a backoff of up to thirty seconds — and what used to cut the backoff
     * short was every read the window made reaching the server and coming back
     * ({@link reached} → `serverAnswered`). The copy answers those reads now, so after a blip the socket
     * waited out its backoff while the window read a copy nothing was bringing up to date.
     *
     * So an answer given while the socket is down sends one probe behind it, at most every few seconds:
     * a server that answers is proof it is there, the socket dials at once, and its catch-up brings the
     * copy level and tells the window what moved. A probe that fails says nothing — the socket's own
     * backoff and the shell's probe are what decide the app is offline.
     */
    keepTheCopyLevel(): void {
        const gateway = this.options.gateway;
        const server = this.options.session.serverUrl();
        const now = Date.now();
        if (!gateway || gateway.online !== false || !server || now - this.levelCheckedAt < levelCheckEveryMs) {
            return;
        }
        this.levelCheckedAt = now;
        void fetch(new URL(probePath, server), { signal: AbortSignal.timeout(probeMs) })
            .then(async (answer) => {
                const platform = answer.ok && (await fromThePlatform(answer));
                // best-effort: a body nobody reads; the connection goes either way.
                await answer.body?.cancel().catch(() => undefined);
                if (platform) {
                    this.reached();
                }
            })
            // A probe that fails says nothing (see above): the socket's backoff decides, not this.
            .catch(() => undefined);
    }
}
