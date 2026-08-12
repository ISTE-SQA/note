import { logger } from "@/lib/logger";
import { useLocalStorage, type RemovableRef } from "@vueuse/core";
import { computed, type ComputedRef } from "vue";

/**
 * What you keep opening, so the start page has something to offer before anything is typed.
 *
 * Per browser rather than per user, and deliberately: this is a record of *this machine's* habits,
 * like the sidebar's width and the theme. It is also the only honest place for it — nothing on the
 * server knows what has been opened, because opening a container is a read the shell performs on its
 * own, and adding a write to every read to find out would be a request per glance.
 *
 * The ranking is frecency, the shape Firefox's address bar and every editor's "recent files" use: a
 * count that decays with time, so yesterday's twenty visits outrank this morning's one but not for
 * long, and a thing opened once and never again drops off by itself.
 */
export interface RecentEntry {
    id: string;
    /** How many times it has been opened, as a decayed count rather than a tally. */
    score: number;
    /** Epoch millis of the last open — the tiebreaker, and what the decay is measured from. */
    at: number;
}

/** Kept short: this is a shortlist, not a history, and it is read on every keystroke of an empty box. */
const limit = 40;

/**
 * The half-life of an open, in days. A fortnight means a container opened daily stays near the top
 * for as long as that lasts and slides off a couple of weeks after it stops — which is about how long
 * "what am I working on" stays true.
 */
const halfLifeDays = 14;

const stored: RemovableRef<RecentEntry[]> = useLocalStorage<RecentEntry[]>("note.recent-containers", []);

function decay(entry: RecentEntry, now: number): number {
    const days = (now - entry.at) / 86_400_000;
    return entry.score * Math.pow(0.5, days / halfLifeDays);
}

/** The ids worth offering, best first. */
export const recentContainers: ComputedRef<RecentEntry[]> = computed(() => {
    const now = Date.now();
    return [...stored.value].sort((left, right) => decay(right, now) - decay(left, now) || right.at - left.at);
});

/**
 * Records an open. Called from the shell's one door (`components/search/navigate.ts`), so every route
 * in — a sidebar click, a search hit, a deep link, a plugin's `ui.open` — counts once and only once.
 */
export function rememberOpened(containerId: string): void {
    try {
        const now = Date.now();
        const existing = stored.value.find((entry) => entry.id === containerId);
        // The previous score is decayed *before* the increment, which is what keeps the number a
        // measure of recent habit rather than a total that only ever grows.
        const score = existing ? decay(existing, now) + 1 : 1;
        const rest = stored.value.filter((entry) => entry.id !== containerId);
        stored.value = [{ id: containerId, score, at: now }, ...rest]
            .sort((left, right) => decay(right, now) - decay(left, now))
            .slice(0, limit);
    } catch (error) {
        // Storage can be full or disabled. A missing shortlist is not worth failing an open over.
        logger.warn("could not record a recently opened container", error);
    }
}

/** Drops a container that no longer exists, or that the user may no longer read. */
export function forgetOpened(containerId: string): void {
    stored.value = stored.value.filter((entry) => entry.id !== containerId);
}
