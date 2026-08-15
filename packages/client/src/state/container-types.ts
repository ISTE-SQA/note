import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
import type { ContainerTypeDescriptor } from "@/lib/api";
import type { ContainerAction } from "@note/protocol";
import { api } from "@/state/auth";
import { computed, ref, watch, type ComputedRef } from "vue";

/**
 * What container types exist, as the client needs to know it (Note.md §2.3).
 *
 * The registry is the server's — types come from the installed plugins plus the built-in floor — and
 * this is one cached copy of its answer. It is fetched whole, once, rather than per menu, because two
 * of its three consumers ask a question about a type they are already looking at:
 *
 * - **is this type structural?** A structural type is a container of containers with nothing of its
 *   own to show. The sidebar asks this on every row it draws and every click it handles, so the
 *   answer cannot be a promise; a row that had to await a fetch to know whether to expand or to open
 *   would do the wrong thing for a frame, visibly.
 * - **what may be created in here?** Answered locally from `creatableIn`, so a "New…" menu opens with
 *   its items already in it. The server re-checks on create (`assertCreatableIn`) — this is the menu,
 *   not the rule.
 *
 * Installing, enabling or removing a plugin changes the set, so it is refetched on `pluginChanged`
 * and after a reconnect, the same way `state/plugins.ts` treats its own listing.
 */

const byType = ref(new Map<string, ContainerTypeDescriptor>());
const loaded = ref(false);

/** Every known type, in the order the registry returned them. */
export const containerTypes: ComputedRef<ContainerTypeDescriptor[]> = computed(() => [...byType.value.values()]);

export function describeType(type: string | undefined): ContainerTypeDescriptor | undefined {
    return type === undefined ? undefined : byType.value.get(type);
}

/**
 * Whether a type is pure structure — no view, no tab, a click expands it.
 *
 * An unknown type is *not* structural: a container whose plugin is missing still has something to
 * say (`ContainerHost` explains which plugin is not installed), and treating it as a directory would
 * hide that behind a chevron. The one exception is the answer before the listing arrives, and for
 * that the fallback below is what keeps the first paint honest.
 */
export function isStructural(type: string | undefined): boolean {
    const descriptor = describeType(type);
    if (descriptor) {
        return descriptor.structural;
    }
    // The floor, for the moment between the shell mounting and the listing landing. `directory` is
    // built into the server's registry for the same reason — an instance with no plugins installed
    // still has a tree — and a sidebar full of directories must not spend that moment opening tabs.
    return !loaded.value && type === "directory";
}

/** The types a "New…" menu may offer under a parent of the given type. */
export function creatableIn(parentType: string): ContainerTypeDescriptor[] {
    return containerTypes.value.filter((descriptor) => descriptor.offered && canContain(parentType, descriptor.type));
}

/**
 * Whether a container of one type may live directly inside another (Note.md §2.3).
 *
 * Both ends have to agree — the child names the parents it goes in, the parent names the children it
 * takes — and this is the client's copy of that rule, used to decide what a drag is offering before
 * the drop happens. The server checks the same thing on create and on move; a disagreement here shows
 * up as a drop that is offered and then refused, never as a tree that breaks the rule.
 *
 * An unknown type on either end is permitted rather than refused: the listing may not have landed
 * yet, and a shell that has not finished loading should not start telling people where things go.
 */
export function canContain(parentType: string | undefined, childType: string | undefined): boolean {
    const parent = describeType(parentType);
    const child = describeType(childType);
    const goes = !child || child.creatableIn.includes("*") || child.creatableIn.includes(parentType ?? "");
    const takes = !parent || parent.contains.includes("*") || parent.contains.includes(childType ?? "");
    return goes && takes;
}

/** Whether a link to a container of this type may be put where the container itself may not go. */
export function isReferencable(type: string | undefined): boolean {
    return describeType(type)?.referencable ?? false;
}

/** Whether a container of this type may be duplicated by copy-paste. */
export function isCopyable(type: string | undefined): boolean {
    return describeType(type)?.copyable ?? false;
}

/**
 * The plugin-declared context-menu items for a type (ADR 0023), and who to call for them.
 *
 * Empty for a type whose plugin declares none, and for one whose listing has not landed yet — a menu
 * that has to wait for a fetch to know its own contents is a menu that opens empty and then jumps.
 */
export function actionsFor(type: string | undefined): { pluginId: string; actions: ContainerAction[] } {
    const descriptor = describeType(type);
    return { pluginId: descriptor?.pluginId ?? "", actions: descriptor?.actions ?? [] };
}

let inFlight: Promise<void> | undefined;

/** Called once by the shell. Later calls join the request in flight or return immediately. */
export function ensureContainerTypesLoaded(): Promise<void> {
    if (loaded.value) {
        return Promise.resolve();
    }
    return (inFlight ??= load().finally(() => {
        inFlight = undefined;
    }));
}

export function refreshContainerTypes(): Promise<void> {
    return load();
}

async function load(): Promise<void> {
    try {
        const descriptors = await api.listContainerTypes();
        byType.value = new Map(descriptors.map((descriptor) => [descriptor.type, descriptor]));
        loaded.value = true;
    } catch (error) {
        // Deliberately quiet: nothing on screen is broken by this — rows keep their icons, and the
        // only thing lost is a "New…" menu's contents, which the next refresh restores. A toast here
        // would fire behind the login view on a cold start.
        logger.warn("could not load the container type registry", error);
    }
}

connection.on((message) => {
    if (message.channel === "system" && message.type === "pluginChanged" && loaded.value) {
        void load();
    }
});

watch(connection.state, (state, previous) => {
    if (state === "open" && previous !== "open" && loaded.value) {
        void load();
    }
});
