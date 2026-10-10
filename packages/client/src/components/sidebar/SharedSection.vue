<script setup lang="ts">
import { ScrollArea } from "@note/ui/scroll-area";
import { vTooltip } from "@/state/tooltip";
import { ChevronRight, UserRound } from "@lucide/vue";
import { expanded, rowKey } from "@/state/containers";
import { ensureSharesLoaded, person, sharedGroups } from "@/state/sharing";
import { computed, onMounted, watch } from "vue";
import { flattenTree, rowBody, type FlatRow } from "./flatten";
import SidebarRows from "./SidebarRows.vue";

/**
 * What other people have shared with this account (ADR 0112), below the files tree.
 *
 * **Grouped by who shared it, and a group is not a folder.** That is the one decision this component
 * is about. Two people sharing a folder called `Notes` is the normal case, and a flat list would show
 * two identical rows; a real container per person would be a container nobody owns, that nothing can
 * be created in, that would have to be shared with itself. So the group is a heading with a chevron —
 * it looks like a folder because that is what the shape means to a reader, and it holds nothing,
 * takes no drop, and has no menu.
 *
 * Everything under a group is an ordinary `ContainerRow`: somebody else's tree, expandable, openable,
 * and refusing exactly what the grant refuses. Dragging one into your own tree leaves a **link**,
 * because ownership does not move (ADR 0112) — the row decides that, not this section.
 */
onMounted(ensureSharesLoaded);

/**
 * A group's chevron, keyed like every other expander in the sidebar so that it survives a reload and
 * cannot collide with a container of the same id. `shared:` is the scope's prefix; the owner's id is
 * the only identity a group has.
 */
function groupKey(ownerId: string): string {
    return rowKey("shared", `owner:${ownerId}`);
}

function isOpen(ownerId: string): boolean {
    return expanded.has(groupKey(ownerId));
}

function toggleGroup(ownerId: string): void {
    // The expansion set directly, rather than `toggleExpanded`: that one fetches the children of what
    // it opens, and a group has none to fetch. What is under it is already in hand — the overview
    // listed it — which is exactly what makes a group not a container.
    const key = groupKey(ownerId);
    if (expanded.has(key)) {
        expanded.delete(key);
    } else {
        expanded.add(key);
    }
}

/**
 * A group starts open.
 *
 * The section exists to show what somebody shared, and a column of closed names is a list of people
 * rather than a list of things. So a new group is opened as it appears, once — which leaves closing
 * one a decision that sticks, and does not reopen it every time the overview is refetched.
 */
const seen = new Set<string>();
watch(
    () => sharedGroups.value.map((group) => group.owner.id),
    (owners) => {
        for (const ownerId of owners) {
            if (!seen.has(ownerId)) {
                seen.add(ownerId);
                expanded.add(groupKey(ownerId));
            }
        }
    },
    { immediate: true }
);

/**
 * The section's rows: a heading per person, and that person's shared containers beneath it when the
 * heading is open.
 *
 * One flat list rather than a list of lists, because it is windowed as one: two scrollers, or two
 * virtual ranges, would be two things that have to agree about where the reader is.
 */
const rows = computed<FlatRow[]>(() =>
    sharedGroups.value.flatMap((group) => {
        const header: FlatRow = {
            kind: "group",
            key: `shared/${group.owner.id}`,
            depth: 0,
            ownerId: group.owner.id
        };
        return isOpen(group.owner.id) ? [header, ...flattenTree(group.containers, "shared", 1)] : [header];
    })
);

function displayName(ownerId: string): string {
    return person(ownerId)?.displayName ?? "Someone else";
}

function address(ownerId: string): string {
    return person(ownerId)?.email ?? "";
}
</script>

<template>
    <ScrollArea class="scroll-area-fill min-h-0 flex-1">
        <div
            class="flex min-h-full flex-col px-1.5 pt-1 pb-1.5"
            role="tree"
            aria-label="Shared with me"
            data-testid="shared-tree"
        >
            <SidebarRows :rows="rows" scope="shared">
                <template #group="{ row, pinned }">
                    <!--
                        A heading, drawn where a folder row would be so the section reads like the rest
                        of the sidebar — and deliberately not a `treeitem` with a container behind it:
                        it is `role="treeitem"` for the keyboard and carries no id, no drop target and
                        no context menu, because there is nothing underneath it to act on.
                    -->
                    <!-- `pinned` is the copy drawn at the top while this person's things scroll past
                         (`SidebarRows`): hidden from the tree's semantics there, and out of the tab order,
                         because the real heading is still in the list below. -->
                    <div
                        :role="pinned ? undefined : 'treeitem'"
                        :aria-expanded="pinned ? undefined : isOpen(row.ownerId)"
                        :aria-label="pinned ? undefined : displayName(row.ownerId)"
                        class="relative"
                    >
                        <button
                            v-tooltip="address(row.ownerId)"
                            type="button"
                            :tabindex="pinned ? -1 : undefined"
                            class="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm outline-none select-none hover:bg-accent/75 focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
                            :style="{ height: `${rowBody}px` }"
                            :data-owner-id="pinned ? undefined : row.ownerId"
                            :data-testid="pinned ? 'shared-owner-pinned' : 'shared-owner'"
                            @click="toggleGroup(row.ownerId)"
                        >
                            <ChevronRight
                                class="size-4 shrink-0 text-muted-foreground transition-transform duration-200 ease-out"
                                :class="isOpen(row.ownerId) && 'rotate-90'"
                                aria-hidden="true"
                            />
                            <UserRound class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                            <!-- The name, and the address only in the tooltip. Side by side the
                                 address won the width every time — the row read "Robin D… robin@…",
                                 which is the one part of it nobody was looking for. -->
                            <span class="truncate">{{ displayName(row.ownerId) }}</span>
                        </button>
                    </div>
                </template>
            </SidebarRows>
        </div>
    </ScrollArea>
</template>
