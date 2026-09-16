import { placementAllowed } from "@note/container-model";
import { connection } from "@/lib/connection";
import { copyFirst } from "@/lib/copy-first";
import { answeredFromCopy } from "@/lib/api";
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

/**
 * Whether something other than the user decides this container's name and place (D3).
 *
 * A mirrored mail, folder or thread; a wiki page; a RocketChat room or message; a section of a
 * document. The sidebar offers no rename, no appearance, no cut and no delete over one — see the
 * manifest's `derived` for what each of those did before, which was between nothing and quietly
 * lying.
 *
 * An **unknown** type is not derived, for the same reason it is not structural: a container whose
 * plugin is missing is one the person may still need to move out of the way or throw away, and a
 * shell that has not loaded the registry yet must not spend that moment refusing gestures. The cost
 * of being wrong in this direction is a menu item that fails; in the other it is a tree that has
 * quietly gone read-only and says nothing about why.
 */
export function isDerived(type: string | undefined): boolean {
    return describeType(type)?.derived ?? false;
}

/**
 * Whether deleting one of these is final — no trash entry, no restore (ADR 0123).
 *
 * `link` is the platform's own case and, at the time of writing, the only one: deleting a link
 * deletes a *name*, and what it named stays where it is, so there is nothing for a trash entry to
 * hold. What this answers is whether the shell has to **ask first**: the trash is what makes an
 * ordinary delete safe to do on one click, and a delete with no trash behind it is not.
 *
 * An unknown type is not immediate, for the same reason it is not derived — the cautious answer here
 * is the recoverable one, and a shell that has not loaded the registry must not turn a delete into a
 * shredder.
 */
export function deletesImmediately(type: string | undefined): boolean {
    return describeType(type)?.deletion === "immediate";
}

/**
 * Whether the sidebar leaves this row out (ADR 0155): its type names a `config` key, and the key is
 * `true`. A mail folder the person unticked, or one that is empty on the server.
 *
 * An unknown type hides nothing. A row that is drawn and should not have been is a nuisance; a row
 * that is missing because the registry had not loaded yet is a container nobody can find.
 */
export function isHiddenInTree(container: { type: string; config: unknown }): boolean {
    const key = describeType(container.type)?.hiddenBy;
    if (!key) {
        return false;
    }
    const config = container.config as Record<string, unknown> | null;
    return config?.[key] === true;
}

/** Whether deleting one of these destroys a stored credential with it. See `secrets` in the manifest. */
export function holdsSecrets(type: string | undefined): boolean {
    return (describeType(type)?.secrets?.length ?? 0) > 0;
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
 * An unknown type on either end is permitted rather than refused. That is for the container whose
 * plugin is *gone* — disabled, uninstalled, never installed here — which still has to be movable, or
 * a missing plugin would strand everything it ever made.
 *
 * **No registry at all is a different answer, and it is no.** Both halves of the rule read the
 * listing, so an empty one turns every question into "unknown on both ends" and therefore into yes:
 * the sidebar offered a publication dropped inside another publication, a chat inside a document,
 * anything anywhere, and the server refused each one after the fact with a toast. The listing is a
 * fetch, so it is missing for a moment on every cold start and for the whole session if that fetch
 * ever failed — which is why {@link load} now keeps trying. Until it lands the client does not know
 * the rules and must not pretend to; the cost is that a drop cannot be *offered* in the first
 * moments, and nothing else in the shell asks this question that early.
 */
export function canContain(parentType: string | undefined, childType: string | undefined): boolean {
    if (!loaded.value) {
        return false;
    }
    // The rule itself is `container-model`'s since ADR 0056 — the server checks placements with the
    // same function, and so does the workflow canvas. What is left here is the shell's own answer to
    // "and what if I have not been told the types yet", which is the `loaded` guard above.
    return placementAllowed(
        { type: childType ?? "", describes: describeType(childType) },
        { type: parentType ?? "", describes: describeType(parentType) }
    );
}

/**
 * Whether this type is an application over everything beneath it (ADR 0087).
 *
 * A type that says so captures the *opening* of anything in its subtree: a chat message opens the
 * chat client at that message, a mail opens the mailbox at that mail. It changes nothing about what
 * the container **is** — a link still points at the message, an embed still draws the message, and a
 * search under a captured subtree still covers all of it. It is a claim about a gesture (ADR 0028).
 *
 * Read by `openContainer` and by `hitLocation`, and by nothing else.
 */
export function capturesOpen(type: string | undefined): boolean {
    return describeType(type)?.openCapture === true;
}

/**
 * Whether **anything** on this instance captures, which is what makes the walk in `openContainer`
 * free on an instance where nothing does.
 *
 * Resolving capture means knowing a container's ancestry, and that is a request per uncached level.
 * Most installs have no capturing type at all and every open would pay for a question whose answer is
 * fixed, so it is asked once, of the registry the shell already holds.
 */
export const anythingCapturesOpen: ComputedRef<boolean> = computed(() =>
    containerTypes.value.some((descriptor) => descriptor.openCapture)
);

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

/**
 * The wait before trying again, doubling to a minute. There is no cap on the *number* of attempts
 * because there is no sensible number: the registry is what the sidebar's rules are made of, and a
 * shell that has given up on it looks perfectly well and quietly cannot say where anything goes.
 */
const FIRST_RETRY_MS = 1_000;
const LONGEST_RETRY_MS = 60_000;

let retry: ReturnType<typeof setTimeout> | undefined;
let wait = FIRST_RETRY_MS;

async function load(): Promise<void> {
    try {
        // The copy first on a desktop app (ADR 0174), because what waits on this is the sidebar's
        // whole idea of what may be made and where — and the registry it describes moves with a
        // deploy, not with anything somebody is doing right now.
        const keep = (descriptors: ContainerTypeDescriptor[]): void => {
            byType.value = new Map(descriptors.map((descriptor) => [descriptor.type, descriptor]));
        };
        keep(
            await copyFirst<ContainerTypeDescriptor[]>({
                key: "container-types",
                ask: async (fromTheCopy) => {
                    const answer = await api.listContainerTypes(undefined, { copyFirst: fromTheCopy });
                    return { value: answer, fromCopy: answeredFromCopy(answer) };
                },
                onUpdate: keep,
                same: (left, right) => JSON.stringify(left) === JSON.stringify(right)
            })
        );
        loaded.value = true;
        clearTimeout(retry);
        retry = undefined;
        wait = FIRST_RETRY_MS;
    } catch (error) {
        // Deliberately quiet: nothing on screen is broken by this — rows keep their icons, and what
        // is lost is a "New…" menu's contents and, until it lands, the ability to offer a drop. A
        // toast here would fire behind the login view on a cold start.
        logger.warn("could not load the container type registry", error);
        // A failed *first* load used to be permanent: both refreshes below were gated on having
        // loaded once, so the one case that needed them was the one case they skipped, and the
        // session ran without any containment rules at all.
        if (!loaded.value && retry === undefined) {
            retry = setTimeout(() => {
                retry = undefined;
                void load();
            }, wait);
            wait = Math.min(wait * 2, LONGEST_RETRY_MS);
        }
    }
}

connection.on((message) => {
    if (message.channel === "system" && message.type === "pluginChanged") {
        void load();
    }
});

// Every connect, not only a *re*connect: if the first fetch failed, this is the earliest good news.
watch(connection.state, (state, previous) => {
    if (state === "open" && previous !== "open") {
        void load();
    }
});
