/**
 * Where the plugin load pass is — the chain refreshes run on, whether the shell has started it, and
 * whether one is running — and the one wait on it that plugins and the shell share.
 *
 * Its own module because the loader writes it and the plugin contexts read it (a capability call
 * waits on {@link whenPluginsSettled}), while the loader is what builds those contexts.
 */

/** The load pass's state; written by the loader only. */
interface LoadPass {
    /** Serialises refreshes: two `pluginChanged` frames in a row must not race each other's teardown. */
    queue: Promise<void>;
    /** Whether the shell has asked for the first load (`ensurePluginsLoaded`). */
    started: boolean;
    /**
     * True while a refresh pass is importing and activating plugins.
     *
     * Read by {@link whenPluginsSettled}, which must not be awaited from inside the pass: a plugin asking
     * the platform something during its own `activate` would be waiting for a pass that is waiting for it.
     */
    settling: boolean;
}

/** The one load pass of this window. */
export const loadPass: LoadPass = { queue: Promise.resolve(), started: false, settling: false };

/**
 * Resolves when the current load pass has finished — or immediately, when one is not running or when
 * the caller *is* the load pass.
 *
 * It exists because "is a calendar installed?" has no honest answer while the plugins are still being
 * imported. Capabilities are registered as each plugin activates, one after another, so a plugin that
 * asks at first paint gets `undefined` for a provider that is three imports away from existing — and
 * a chat message that carried an invitation drew a file called `invite.ics` rather than the event,
 * for exactly as long as the calendar took to load and never again after a reload. A question asked
 * during startup deserves the answer startup is about to have.
 */
export async function whenPluginsSettled(): Promise<void> {
    if (!loadPass.settling) {
        return;
    }
    // Bounded, and the bound is the whole subtlety: a plugin that asked this *during its own
    // activation* would be waiting for a pass that is waiting for it. Nothing does that today, and a
    // deadlock is not a thing to leave lying around for whoever does it first — so a caller that has
    // somehow got itself inside the pass waits a few seconds and is told what is known so far, which
    // is exactly the behaviour this function was written to improve on.
    await Promise.race([loadPass.queue.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 4000))]);
}
