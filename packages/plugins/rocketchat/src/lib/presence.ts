import type { PluginContext } from "@note/plugin-api";

/**
 * Telling RocketChat whether the person is here (§7.7).
 *
 * The service holds one socket per chat account, and RocketChat reads a signed-in socket as "online"
 * — so without this, every account mirrored into Note was shown as online to its colleagues around the
 * clock. The service now asks the browsers instead (`service/realtime.ts`): each open window says once
 * a minute whether somebody is using it, and the account is online while any window says yes and away
 * once none has for a couple of minutes.
 *
 * **"Using it" is input, not focus.** A window on a second monitor that is being read counts; one left
 * open over lunch does not. Five minutes without a key or a pointer is idle, which is where
 * RocketChat's own client puts it, and a hidden window is idle at once.
 *
 * **Only the accounts this person owns.** A server shared with somebody else is still *its owner's*
 * account, and a reader's activity must not make the owner look present.
 */

const IDLE_AFTER_MS = 5 * 60_000;
const BEAT_MS = 60_000;
/** Servers are looked for again now and then, so an account added in this session is included. */
const LOOK_AGAIN_MS = 10 * 60_000;

/** One window's presence reporting: what it last told the service, and about which accounts. */
interface PresenceState {
    ctx: PluginContext;
    /** One id per window, for as long as the window lives: the service keeps the last word from each. */
    client: string;
    lastInput: number;
    active: boolean;
    servers: string[];
    lookedAt: number;
    stopped: boolean;
}

/** Whether somebody is at this window: it is visible and has had input within the idle limit. */
function isActive(state: PresenceState): boolean {
    return document.visibilityState === "visible" && Date.now() - state.lastInput < IDLE_AFTER_MS;
}

/** The chat accounts this person owns, looked up again at most every `LOOK_AGAIN_MS`; the last list on failure. */
async function ownServers(state: PresenceState): Promise<string[]> {
    const { ctx } = state;
    if (Date.now() - state.lookedAt < LOOK_AGAIN_MS) {
        return state.servers;
    }
    state.lookedAt = Date.now();
    try {
        const found = await ctx.containers.search("", { types: ["rocketchat-server"], limit: 50 });
        const containers = await ctx.containers.many(found.map((hit) => hit.id));
        const me = ctx.platform.user.id;
        state.servers = [...containers.values()].filter((server) => server.ownerId === me).map((server) => server.id);
    } catch (error) {
        ctx.log.debug("could not list the chat accounts for presence", { error: String(error) });
    }
    return state.servers;
}

/** Tells the service, for every account this person owns, whether this window is active; never throws. */
async function say(state: PresenceState, now: boolean): Promise<void> {
    for (const containerId of await ownServers(state)) {
        // Nothing to do about a failure: offline, a server removed a moment ago, a service restarting.
        // Silence is read as "not here" after a couple of minutes, which is the right answer to all three.
        void state.ctx
            .rpc({ containerId, action: "presence", payload: { active: now, client: state.client } })
            .catch(() => undefined);
    }
}

/** Re-reads whether the window is active and tells the service only when that changed. */
function check(state: PresenceState): void {
    const now = isActive(state);
    if (now !== state.active) {
        state.active = now;
        void say(state, now);
    }
}

/**
 * Tells the service, for as long as this window lives, whether somebody is at it — so the account's
 * status says so. Returns what stops it.
 */
export function startPresence(ctx: PluginContext): () => void {
    const state: PresenceState = {
        ctx,
        client: crypto.randomUUID(),
        lastInput: Date.now(),
        active: false,
        servers: [],
        lookedAt: 0,
        stopped: false
    };

    const onInput = (): void => {
        state.lastInput = Date.now();
        check(state);
    };
    const onVisibility = (): void => check(state);
    const events = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;
    for (const type of events) {
        window.addEventListener(type, onInput, { passive: true, capture: true });
    }
    document.addEventListener("visibilitychange", onVisibility);
    const onHide = (): void => {
        state.active = false;
        void say(state, false);
    };
    window.addEventListener("pagehide", onHide);

    const beat = setInterval(() => {
        check(state);
        // Repeated while active, because the service forgets a window that stops saying it.
        if (state.active && !state.stopped) {
            void say(state, true);
        }
    }, BEAT_MS);

    check(state);

    return () => {
        state.stopped = true;
        clearInterval(beat);
        for (const type of events) {
            window.removeEventListener(type, onInput, { capture: true });
        }
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("pagehide", onHide);
        if (state.active) {
            void say(state, false);
        }
    };
}
