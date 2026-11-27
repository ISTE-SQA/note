import type { IncomingMessage } from "node:http";
import type { URL } from "node:url";
import type { OriginContext } from "./context.js";
import { learnUser } from "./held-session.js";

/**
 * **A refresh is never abandoned upstream** (2026-11-27).
 *
 * A refresh rotates the session on the server the moment it arrives, whether or not its answer gets
 * back. This proxy used to abort one that had not begun answering within the window's deadline — two
 * seconds once a probe had failed — and answer the window with the session this machine remembers,
 * keeping the old cookie. On a phone on a bad network that is the common case, not the rare one: the
 * server had rotated, the answer was lost, and the next refresh presented a token the server had
 * rotated away. Reuse detection then revoked the family and the phone was signed out for good.
 *
 * So the window is still answered at its deadline — nobody waits on a dead network — but the refresh
 * goes on. When its answer arrives, late, the cookie it sets is kept and the user it names remembered,
 * exactly as if it had been on time; and the next refresh waits for it ({@link OriginContext.settlingRefresh}),
 * so it carries the cookie the server is expecting.
 */

/** How long a refresh may go on upstream after the window was answered without it. */
export const refreshOutlivesMs = 60_000;

/** Whether this request rotates the session: the one request that must never be given up on. */
export function rotatesSession(request: IncomingMessage, url: URL): boolean {
    return request.method === "POST" && url.pathname === "/api/auth/refresh";
}

const late = Symbol("late");

/**
 * The refresh's answer, if it begins within `deadline`. Otherwise throws, as an abandoned request
 * would, so the window is answered without the server — and leaves the refresh running, its answer
 * absorbed when it arrives. `settled` is called once the refresh has finished either way.
 */
export async function awaitRotation(
    ctx: OriginContext,
    asking: Promise<Response>,
    deadline: number,
    settled: () => void
): Promise<Response> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<typeof late>((resolve) => {
        timer = setTimeout(() => resolve(late), deadline);
    });
    try {
        const first = await Promise.race([asking, expired]);
        if (first !== late) {
            settled();
            return first;
        }
    } catch (error) {
        settled();
        throw error;
    } finally {
        clearTimeout(timer);
    }
    ctx.settlingRefresh = asking
        .then((answer) => absorbLateRotation(ctx, answer))
        .catch((error: unknown) => {
            ctx.options.log.info({ err: error }, "a refresh the window went on without never answered");
        })
        .finally(() => {
            settled();
            ctx.settlingRefresh = undefined;
        });
    const timeout = new Error(
        `the refresh did not begin answering within ${deadline} ms; it goes on without the window`
    );
    timeout.name = "TimeoutError";
    throw timeout;
}

/** A refresh's late answer: the server is there, and its cookie and user are what this machine holds now. */
async function absorbLateRotation(ctx: OriginContext, answer: Response): Promise<void> {
    ctx.reach.reached();
    const setCookie = answer.headers.getSetCookie?.() ?? [];
    // A 5xx is the server failing, not answering about the session: nothing it says about cookies counts.
    if (setCookie.length > 0 && answer.status < 500) {
        ctx.options.session.absorbCookies(setCookie);
    }
    if (answer.status === 200) {
        learnUser(ctx, Buffer.from(await answer.arrayBuffer()));
    } else {
        await answer.body?.cancel();
    }
    ctx.options.log.info(
        { status: answer.status },
        "a refresh answered after the window went on without it; its session is the one kept"
    );
}
