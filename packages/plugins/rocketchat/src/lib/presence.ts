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

/**
 * Tells the service, for as long as this window lives, whether somebody is at it — so the account's
 * status says so. Returns what stops it.
 */
export function startPresence(ctx: PluginContext): () => void {
    // One id per window, for as long as the window lives: the service keeps the last word from each.
    const client = crypto.randomUUID();
    let lastInput = Date.now();
    let active = false;
    let servers: string[] = [];
    let lookedAt = 0;
    let stopped = false;

    const isActive = (): boolean => document.visibilityState === "visible" && Date.now() - lastInput < IDLE_AFTER_MS;

    async function ownServers(): Promise<string[]> {
        if (Date.now() - lookedAt < LOOK_AGAIN_MS) {
            return servers;
        }
        lookedAt = Date.now();
        try {
            const found = await ctx.containers.search("", { types: ["rocketchat-server"], limit: 50 });
            const containers = await ctx.containers.many(found.map((hit) => hit.id));
            const me = ctx.platform.user.id;
            servers = [...containers.values()].filter((server) => server.ownerId === me).map((server) => server.id);
        } catch (error) {
            ctx.log.debug("could not list the chat accounts for presence", { error: String(error) });
        }
        return servers;
    }

    async function say(now: boolean): Promise<void> {
        for (const containerId of await ownServers()) {
            // Nothing to do about a failure: offline, a server removed a moment ago, a service restarting.
            // Silence is read as "not here" after a couple of minutes, which is the right answer to all three.
            void ctx.rpc({ containerId, action: "presence", payload: { active: now, client } }).catch(() => undefined);
        }
    }

    function check(): void {
        const now = isActive();
        if (now !== active) {
            active = now;
            void say(now);
        }
    }

    const onInput = (): void => {
        lastInput = Date.now();
        check();
    };
    const events = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;
    for (const type of events) {
        window.addEventListener(type, onInput, { passive: true, capture: true });
    }
    document.addEventListener("visibilitychange", check);
    const onHide = (): void => {
        active = false;
        void say(false);
    };
    window.addEventListener("pagehide", onHide);

    const beat = setInterval(() => {
        check();
        // Repeated while active, because the service forgets a window that stops saying it.
        if (active && !stopped) {
            void say(true);
        }
    }, BEAT_MS);

    check();

    return () => {
        stopped = true;
        clearInterval(beat);
        for (const type of events) {
            window.removeEventListener(type, onInput, { capture: true });
        }
        document.removeEventListener("visibilitychange", check);
        window.removeEventListener("pagehide", onHide);
        if (active) {
            void say(false);
        }
    };
}
