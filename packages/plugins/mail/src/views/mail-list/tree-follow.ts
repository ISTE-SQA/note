import type { ContainerContext } from "@note/plugin-api";
import { onBeforeUnmount, type ComputedRef, type Ref, type ShallowRef } from "vue";
import type { Row } from "./rows";

/**
 * The list following the container tree (`MailList.vue`): which change asks for which redraw — a row
 * taken off now, one row drawn again, or the folder listed again — coalesced over a burst.
 *
 * A module of its own because it is the list's whole answer to "something changed", and the sorting
 * of a change into one of three kinds reads best without the rest of the list around it.
 */

/** What following the tree reads and does of the list it redraws. */
export interface FollowedList {
    readonly containers: ContainerContext["containers"];
    rows: ShallowRef<Row[]>;
    selected: Ref<string | undefined>;
    folderId: ComputedRef<string>;
    closeReader(): void;
    /** Lists the folder again; `quiet` is the reload nobody asked for. */
    load(options: { quiet?: boolean }): Promise<void>;
    /** A conversation filed in the folder changed without being a row of it. */
    conversationChanged(id: string): Promise<void>;
    /** One row drawn again, for a change that cannot have altered which rows there are. */
    refreshRow(containerId: string): Promise<void>;
}

/** One change {@link followTree} hears from the container tree. */
type TreeChange = Parameters<Parameters<ContainerContext["containers"]["onChanged"]>[0]>[0];

/** What {@link followTree} has heard and not yet redrawn, shared by its steps. */
interface TreeFollow {
    /** Rows whose own container, or a container inside them, changed. */
    dirty: Set<string>;
    /** Conversations in the folder that changed without being rows of it — see {@link conversationChanged}. */
    conversations: Set<string>;
    /** The coalescing timer of {@link flushTreeSoon}. */
    pending: ReturnType<typeof setTimeout> | undefined;
    /** Which rows exist may have changed: the next flush lists the folder again instead of redrawing rows. */
    reloading: boolean;
}

/**
 * (Re)starts the 200 ms window that coalesces a burst of changes, then redraws what `follow` collected:
 * the whole folder when a change needs it, otherwise each changed conversation and row.
 */
function flushTreeSoon(list: FollowedList, follow: TreeFollow): void {
    clearTimeout(follow.pending);
    follow.pending = setTimeout(() => {
        const ids = [...follow.dirty];
        follow.dirty.clear();
        const touched = [...follow.conversations];
        follow.conversations.clear();
        if (follow.reloading) {
            follow.reloading = false;
            void list.load({ quiet: true });
            return;
        }
        for (const id of touched) {
            void list.conversationChanged(id);
        }
        for (const id of ids) {
            void list.refreshRow(id);
        }
    }, 200);
}

/** Sorts one tree change into `follow`: a row taken off now, one row to redraw, or a relist. */
function onTreeChange(list: FollowedList, follow: TreeFollow, event: TreeChange): void {
    // A row is drawn from containers, never from a mail's text, so a body arriving changes nothing
    // here — and a sync filing three hundred of them must not relist the folder for each (ADR 0135).
    if (event.change === "content") {
        return;
    }
    /**
     * What a row is about has gone — a draft sent or thrown away, a mail deleted from the tree.
     * Taken off the list, and out of the reader, **now**: the relist below is 200 ms and a
     * listing away, and until it lands the reader embeds a container the shell has already
     * dropped, which it draws as "not shared with you". A draft in a conversation is a row of
     * the Drafts folder through a link, so its deletion is not an event about this folder at all.
     */
    if (event.change === "deleted" && list.rows.value.some((row) => row.container.id === event.containerId)) {
        list.rows.value = list.rows.value.filter((row) => row.container.id !== event.containerId);
        if (list.selected.value === event.containerId) {
            list.closeReader();
        }
        follow.reloading = true;
        flushTreeSoon(list, follow);
        return;
    }
    const inside = list.rows.value.find((row) => row.container.id === event.parentId);
    const itself =
        event.change === "updated" ? list.rows.value.find((row) => row.container.id === event.containerId) : undefined;
    const row = inside ?? itself;
    if (row) {
        follow.dirty.add(row.container.id);
        flushTreeSoon(list, follow);
        return;
    }
    if (event.parentId === list.folderId.value) {
        if (event.change === "updated") {
            follow.conversations.add(event.containerId);
        } else {
            follow.reloading = true;
        }
        flushTreeSoon(list, follow);
    }
}

/**
 * Following the tree, in the smallest redraw each change actually needs.
 *
 * Three kinds arrive here, and only the last of them can change which rows exist:
 *
 * 1. **inside a conversation on screen** — a mail marked read, a reply mirrored into a thread.
 *    A thread's messages are children of the *thread*, so this folder used to hear nothing at all
 *    about them and drew a row that stayed bold after it had been read.
 * 2. **a row's own container**, renamed or re-summarised: which since ADR 0027 is how most of
 *    the first kind arrives as well, because the row a conversation draws is written on it.
 * 3. **anything else in the folder** — a mail arriving, a conversation deleted. Only then is the
 *    folder listed again.
 *
 * Both of the first two redraw one row (see {@link refreshRow}) and neither touches the scroll.
 * Coalesced, because they arrive in bursts: reading a conversation of fifteen writes fifteen
 * revisions, and the list wants to be redrawn once when they have all landed.
 */
export function followTree(list: FollowedList): void {
    const follow: TreeFollow = { dirty: new Set(), conversations: new Set(), pending: undefined, reloading: false };

    const stop = list.containers.onChanged((event) => onTreeChange(list, follow, event));

    /**
     * Torn down on *unmount*, not on the view's disposal.
     *
     * Inside the account view this component is rebuilt every time the rail moves — `ctx.onDispose`
     * fires when the whole view closes, so hooking it here would leave a subscription and a resize
     * observer behind for every folder anybody visited, all of them still redrawing a list that is no
     * longer on screen.
     */
    onBeforeUnmount(() => {
        clearTimeout(follow.pending);
        stop();
    });
}
