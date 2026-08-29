import { loadedPlugins } from "@/state/plugins";

/**
 * What to call a notification's `source` in front of a person.
 *
 * `source` is a plugin id or the literal `shell` (see `protocol/notifications.ts`), and both are
 * developer text: `dev.note.document` was the most prominent thing on every row of the centre, set
 * above the title somebody had actually written. The registry the shell already holds knows the
 * plugin's name, and the settings dialog already calls the platform's own notices "Note itself" —
 * this is that same pair of answers, in the one place a row needs them.
 *
 * Falls back to the id, which is the honest answer for a backend-only plugin (D9): it has no bundle
 * to load, so nothing in this browser has ever been told its name.
 */
export function sourceName(source: string): string {
    if (source === "shell") {
        return "Note itself";
    }
    const plugin = loadedPlugins.value.find((candidate) => candidate.id === source);
    return plugin?.name || source;
}
