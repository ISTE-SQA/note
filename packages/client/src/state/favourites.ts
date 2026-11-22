import { logger } from "@/lib/logger";
import { updateUserSettings, userSettings } from "@/state/auth";
import { containersById, ensureContainer } from "@/state/containers";
import type { Container } from "@note/protocol";
import { computed, ref, watch, type ComputedRef } from "vue";

/**
 * Favourites: the containers pinned to the top of the sidebar (§6.4, the last of Milestone 5's
 * settings stubs).
 *
 * They are a **user setting**, not a container of links, and the difference is deliberate. A link is
 * a second name for something and lives somewhere in a tree; a favourite is a shortcut that belongs
 * to a person and to no place at all — it follows you to another browser, it is not something a
 * collaborator can find in your tree, and removing one changes nothing about the container.
 *
 * The list is ids. Titles and icons are the container's own, resolved through the store, so a rename
 * shows up here without anything having to be told.
 */

const ids: ComputedRef<string[]> = computed(() => userSettings.value.favouriteContainerIds ?? []);

/** Ids that turned out not to resolve. Kept so a broken row is dropped rather than drawn empty. */
const unresolved = ref(new Set<string>());

export const favouriteIds = ids;

/** The favourites as containers, in their saved order, leaving out any that do not resolve. */
export const favourites: ComputedRef<Container[]> = computed(() =>
    ids.value
        .filter((id) => !unresolved.value.has(id))
        .map((id) => containersById.get(id))
        .filter((container): container is Container => container !== undefined)
);

/** Whether a container is in this user's favourites, resolved or not. */
export function isFavourite(id: string): boolean {
    return ids.value.includes(id);
}

/**
 * Loads whichever favourites the store has not seen.
 *
 * A container that cannot be read — deleted, or unshared — is remembered as unresolved rather than
 * retried on every render, and is quietly dropped from the setting so the list does not carry it
 * forever.
 */
export function ensureFavouritesLoaded(): void {
    for (const id of ids.value) {
        if (containersById.has(id) || unresolved.value.has(id)) {
            continue;
        }
        void ensureContainer(id).catch(() => {
            unresolved.value = new Set(unresolved.value).add(id);
            void prune();
        });
    }
}

/** Watching rather than calling once: the list changes when another tab changes it. */
watch(ids, ensureFavouritesLoaded, { immediate: false });

/**
 * Adds a container to the end of the favourites, or takes it out. Saved as a user setting; a failed save
 * is logged, not thrown.
 */
export async function toggleFavourite(id: string): Promise<void> {
    const next = isFavourite(id) ? ids.value.filter((other) => other !== id) : [...ids.value, id];
    await save(next);
}

/** Takes a container out of the favourites if it is there. Same failure contract as {@link toggleFavourite}. */
export async function removeFavourite(id: string): Promise<void> {
    if (isFavourite(id)) {
        await save(ids.value.filter((other) => other !== id));
    }
}

/**
 * Adds a container to the favourites at a position, or moves it there if it is already one.
 *
 * The drop half of "drag something into the favourites" (§6.4). It is one function rather than an add
 * and a move because a drop cannot know which it is and should not have to: dragging a favourite
 * within the section reorders it, dragging anything else pins it, and both are "this belongs here".
 *
 * `index` is counted **without** the container being placed, the same way a move among siblings is,
 * so dropping a row one place below where it already is means one step down rather than none.
 */
export async function addFavouriteAt(id: string, index?: number): Promise<void> {
    const without = ids.value.filter((other) => other !== id);
    const at = index === undefined ? without.length : Math.max(0, Math.min(index, without.length));
    const next = [...without.slice(0, at), id, ...without.slice(at)];
    // Nothing to write when a drop lands where the row already was — which is most of the near misses
    // a drag produces, and each one would otherwise be a settings write and a re-render.
    if (next.length === ids.value.length && next.every((value, position) => value === ids.value[position])) {
        return;
    }
    await save(next);
}

/** Reorders one favourite to a position in the list — the settings panel's up/down. */
export async function moveFavourite(id: string, delta: number): Promise<void> {
    const current = [...ids.value];
    const from = current.indexOf(id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= current.length) {
        return;
    }
    current.splice(to, 0, ...current.splice(from, 1));
    await save(current);
}

async function prune(): Promise<void> {
    const kept = ids.value.filter((id) => !unresolved.value.has(id));
    if (kept.length !== ids.value.length) {
        await save(kept);
    }
}

async function save(next: string[]): Promise<void> {
    try {
        await updateUserSettings({ favouriteContainerIds: next });
    } catch (error) {
        logger.warn("could not save the favourites", error);
    }
}
