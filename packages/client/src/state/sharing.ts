import { api, currentUser } from "@/state/auth";
import { adopt, containersById, dropContainer } from "@/state/containers";
import { connection } from "@/lib/connection";
import { answeredFromCopy } from "@/lib/api";
import { copyFirst } from "@/lib/copy-first";
import { logger } from "@/lib/logger";
import type { Container, PermissionLevel, ShareOverview, UserSummary } from "@note/protocol";
import { toast } from "vue-sonner";
import { computed, reactive, ref, watch, type ComputedRef } from "vue";

/**
 * What is shared, in both directions (ADR 0116).
 *
 * Three things read from here and they want three different shapes of the same answer:
 *
 * - the **Shared section** of the sidebar wants the containers somebody else shared, grouped by who
 *   shared them;
 * - a **row anywhere in the tree** wants to know whether it is one end of a share, so it can draw a
 *   mark;
 * - the **sharing dialog** wants the people on one container, which is a different call because it is
 *   a different question — this module holds the summary, not the grants.
 *
 * All of it comes from one `GET /api/containers/shares`, which is deliberate: a share is a fact about
 * two accounts, so there is no listing this account already holds that could be filtered into it.
 */

/** The topmost container of each thing somebody else shared, in the order the server listed them. */
const sharedIds = ref<string[]>([]);
/** Containers this account owns that carry a grant of their own — where the "shared by me" mark goes. */
const byMe = reactive(new Set<string>());
/** Who owns what is in {@link sharedIds}, and anybody else a dialog has asked us to name. */
const people = reactive(new Map<string, UserSummary>());

const loading = ref(false);
const loaded = ref(false);

/**
 * The shared containers themselves, resolved through the container store like every other row.
 *
 * Through the store rather than kept here, so that a rename arriving on the socket shows up in the
 * Shared section without this module being told anything — the same arrangement `favourites` uses,
 * and for the same reason.
 */
export const sharedWithMe: ComputedRef<Container[]> = computed(() =>
    sharedIds.value.map((id) => containersById.get(id)).filter((container) => container !== undefined)
);

/**
 * The Shared section's rows, grouped by the person who shared them.
 *
 * Groups are **not folders** and this is where that is decided: they have no container, no id of
 * their own beyond the owner's, and nothing can be dropped into one. They are a heading over the
 * things one person shared, which is the only ordering of that list anybody would ask for.
 */
export interface SharedGroup {
    owner: UserSummary;
    containers: Container[];
}

export const sharedGroups: ComputedRef<SharedGroup[]> = computed(() => {
    const groups = new Map<string, SharedGroup>();
    for (const container of sharedWithMe.value) {
        const owner = people.get(container.ownerId) ?? {
            id: container.ownerId,
            // A grant whose owner the directory did not answer for. Better a row with a placeholder
            // than a section that silently omits something somebody shared.
            displayName: "Someone else",
            email: ""
        };
        const group = groups.get(owner.id) ?? { owner, containers: [] };
        group.containers.push(container);
        groups.set(owner.id, group);
    }
    return [...groups.values()].sort((left, right) => left.owner.displayName.localeCompare(right.owner.displayName));
});

/**
 * Whether this row is the top of something this account has shared out.
 *
 * The container the grant is *attached* to, never the subtree under it: a folder somebody shared is
 * one mark, and the four hundred things inside it that are shared as a consequence are not four
 * hundred more. Somebody looking at a page wants to know it is inside a shared folder, which the
 * folder's own row above it says.
 */
export function isSharedByMe(id: string): boolean {
    return byMe.has(id);
}

/**
 * Whether this row is the top of something somebody shared with this account.
 *
 * Asked by id rather than answered from `ownerId`, and the difference matters: everything *inside* a
 * shared folder is owned by somebody else too, and marking all of it would put a badge on every row
 * of the subtree. The mark belongs where the share begins.
 */
export function isSharedWithMe(id: string): boolean {
    return sharedIds.value.includes(id);
}

/** A person, if we have been told about them. Used to label a grant and to name a group. */
export function person(id: string): UserSummary | undefined {
    return people.get(id);
}

export function rememberPeople(summaries: readonly UserSummary[]): void {
    for (const summary of summaries) {
        people.set(summary.id, summary);
    }
}

/* --- the two writes ------------------------------------------------------------------------------ */

/**
 * Replaces who a container is shared with — the dialog's save.
 *
 * The overview is refreshed rather than patched: the answer to "what is shared" is the server's, a
 * grant can change what *else* is visible (a folder shared at the same moment by somebody else), and
 * the call costs one round trip against a gesture that already cost one.
 */
export async function saveGrants(
    containerId: string,
    grants: readonly { subjectId: string; level: PermissionLevel }[]
): Promise<void> {
    await api.setContainerGrants(containerId, grants);
    await refreshShares();
}

/**
 * Gives up a share. The row goes immediately: the grant is gone, so the container is no longer part
 * of this account's tree, and waiting for a frame that may never come (the person leaving is often
 * the only subscriber) would leave a row that answers 404 to everything.
 *
 * When an ancestor still shares it, nothing is dropped and the toast says why — a button that
 * reported success while the row stayed put reads as broken.
 */
export async function leaveShare(containerId: string): Promise<void> {
    try {
        const { stillShared } = await api.leaveShare(containerId);
        if (!stillShared) {
            dropContainer(containerId);
        }
        await refreshShares();
        if (stillShared) {
            toast.info("Still shared with you", {
                description: "A folder further up is shared with you as well, so this stays."
            });
        }
    } catch (error) {
        toast.error("Could not remove it", {
            description: error instanceof Error ? error.message : String(error)
        });
    }
}

/* --- the dialog ---------------------------------------------------------------------------------- */

/**
 * Which container the sharing dialog is about, or nothing when it is closed.
 *
 * A module singleton with one `<ShareDialog>` mounted in the shell, the same arrangement the settings
 * dialog uses — because the doors are many (a row's context menu, a tab's, the shared section's) and
 * none of them should have to own a dialog. It also means the dialog is not inside the virtual list:
 * a row scrolled out of the window is unmounted, and a dialog it owned would go with it.
 */
const sharingId = ref<string | undefined>(undefined);

export const sharingContainerId: ComputedRef<string | undefined> = computed(() => sharingId.value);

export function openSharing(containerId: string): void {
    sharingId.value = containerId;
}

export function closeSharing(): void {
    sharingId.value = undefined;
}

/** Loads the overview once. Every consumer calls it; the first one pays. */
export function ensureSharesLoaded(): void {
    if (!loaded.value && !loading.value) {
        void refreshShares();
    }
}

export async function refreshShares(): Promise<void> {
    if (loading.value) {
        return;
    }
    loading.value = true;
    try {
        // Into the container store first: the ids below are only useful once the rows they name can
        // be resolved, and a render between the two would draw an empty section.
        const keep = (overview: ShareOverview): void => {
            adopt(overview.withMe);
            rememberPeople(overview.users);
            sharedIds.value = overview.withMe.map((container) => container.id);
            byMe.clear();
            for (const id of overview.byMe) {
                byMe.add(id);
            }
        };
        // The copy first on a desktop app (ADR 0174): without this the sidebar is a section short,
        // and the section is other people's work, which is the half somebody opens the app for.
        keep(
            await copyFirst<ShareOverview>({
                key: "container-shares",
                ask: async (fromTheCopy) => {
                    const answer = await api.listShares({ copyFirst: fromTheCopy });
                    return { value: answer, fromCopy: answeredFromCopy(answer) };
                },
                onUpdate: keep,
                same: (left, right) => JSON.stringify(left) === JSON.stringify(right)
            })
        );
        loaded.value = true;
    } catch (error) {
        // Deliberately quiet. The sidebar draws without this — the tree, the favourites and the
        // top level are all somewhere else — and a toast on every reconnect would be noise about a
        // section that is simply not there yet.
        logger.warn("could not load what is shared", error);
    } finally {
        loading.value = false;
    }
}

/**
 * A grant changed somewhere — this window, another window, or somebody else's.
 *
 * `aclChanged` is the event the platform has always emitted when grants are written; until the Shared
 * section existed, only the sync hub listened to it. A share made in another tab therefore reaches
 * this one without a reload, which is the whole reason a share is worth making from a dialog rather
 * than from a script.
 */
connection.on((message) => {
    if (message.channel === "system" && message.type === "containerChanged" && message.change === "aclChanged") {
        void refreshShares();
    }
});

// Signing in as somebody else makes every answer here wrong. Cleared rather than refetched: the
// sidebar asks again when it mounts, and a stale group carrying the previous account's name in it is
// the one thing this must never draw.
watch(
    () => currentUser.value?.id,
    () => {
        sharedIds.value = [];
        byMe.clear();
        people.clear();
        loaded.value = false;
    }
);
