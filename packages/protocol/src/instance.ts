import { z } from "zod";

/**
 * What this instance has decided for everybody on it.
 *
 * Distinct from a user's settings (`userSettingsSchema`) and from a plugin's (`plugins.ts`): those
 * are preferences and this is a **policy**, set by an administrator and binding on every account
 * including theirs. There is one row of it, and the platform is the only thing that reads it — a
 * plugin is told what it may do by being called or not called, never by being handed the switch.
 */
export const instanceSettingsSchema = z.object({
    /**
     * Whether a mirror may be asked what it has not fetched (ADR 0062), and therefore whether
     * `POST /api/containers/:id/search` and the agent's `search_upstream` do anything at all.
     *
     * **Off unless somebody says otherwise.** Every other search on this instance is answered from
     * this instance: the index is ours, the ranking is ours, and nothing leaves the machine. Upstream
     * search is the one door that is not — it puts a person's search terms on somebody else's server,
     * on a debounce, against credentials the instance holds on their behalf. That is a reasonable
     * thing to want and an unreasonable thing to have happen without being turned on, so the default
     * is the one that reaches nowhere.
     */
    upstreamSearch: z.boolean(),
    /** When the settings were last changed, or null if nobody has ever changed them. */
    updatedAt: z.iso.datetime().nullable()
});

export type InstanceSettings = z.infer<typeof instanceSettingsSchema>;

/** What an administrator may change. Every field optional, and at least one of them required. */
export const instanceSettingsUpdateSchema = z
    .object({
        upstreamSearch: z.boolean().optional()
    })
    .refine((value) => value.upstreamSearch !== undefined, { message: "Nothing to update" });

export type InstanceSettingsUpdate = z.infer<typeof instanceSettingsUpdateSchema>;
