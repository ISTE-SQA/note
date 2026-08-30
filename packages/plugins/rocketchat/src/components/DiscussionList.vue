<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { ScrollArea } from "@note/ui/scroll-area";
import RoomMark from "./RoomMark.vue";
import { matchesDiscussion, type DiscussionRow } from "../lib/threads";
import type { Container } from "@note/protocol";
import { computed } from "vue";

/**
 * The discussions hanging off this room — its own panel, beside the threads one and never inside it.
 *
 * A row here is a **room**: clicking it leaves the conversation the panel is attached to, which is
 * exactly what a thread does not do. That is the whole reason the two are separate lists rather than
 * two headings in one, and it is why this one carries the unread badges: a discussion accumulates
 * messages you have not read, and a thread is part of a room whose badge already counts them.
 */
const props = defineProps<{
    discussions: DiscussionRow[];
    /** What has been typed into the box at the top of the panel. */
    filter: string;
    /** Whether a discussion may be started here — false inside a discussion, and for a reader. */
    canCreate: boolean;
}>();

const emit = defineEmits<{
    "update:filter": [value: string];
    /** Go to this discussion, which is a change of room. */
    open: [Container];
    create: [];
}>();

const rows = computed(() => props.discussions.filter((row) => matchesDiscussion(row, props.filter.trim())));
</script>

<template>
    <div class="flex min-h-0 flex-1 flex-col">
        <!-- The search box and the way to make one, in the strip the rail has the same pair in. -->
        <div class="flex flex-none items-center gap-2 border-b border-border px-2 py-2">
            <Input
                :model-value="filter"
                class="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-[0.6rem] text-[0.8125rem]"
                type="search"
                placeholder="Search discussions"
                aria-label="Search discussions"
                data-testid="chat-discussion-search"
                @update:model-value="emit('update:filter', String($event ?? ''))"
            />
            <Button
                v-if="canCreate"
                class="size-8 flex-none text-muted-foreground"
                variant="ghost"
                size="icon"
                type="button"
                aria-label="New discussion"
                data-tip="New discussion"
                data-testid="chat-new-discussion-from-panel"
                @click="emit('create')"
            >
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                    <path
                        d="M12 5v14M5 12h14"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                    />
                </svg>
            </Button>
        </div>

        <ScrollArea class="min-h-0 flex-1">
            <div class="px-1.5 py-2">
                <p v-if="discussions.length === 0" class="px-2 py-1 text-[0.8125rem] text-muted-foreground">
                    Nothing hangs off this room yet.
                </p>
                <p v-else-if="rows.length === 0" class="px-2 py-1 text-[0.8125rem] text-muted-foreground">
                    No discussion matches “{{ filter }}”.
                </p>

                <ul class="list-none p-0">
                    <li v-for="row in rows" :key="row.container.id">
                        <button
                            class="group/row flex w-full cursor-pointer items-center gap-[0.45rem] rounded-md border-0 px-2 py-[0.35rem] text-left hover:bg-accent hover:text-accent-foreground"
                            type="button"
                            :data-unread="row.info.unread > 0 || undefined"
                            data-testid="chat-discussion-row"
                            @click="emit('open', row.container)"
                        >
                            <RoomMark class="w-4 flex-none" :kind="row.info.kind" discussion />
                            <span class="min-w-0 flex-1 truncate group-data-[unread]/row:font-bold">{{
                                row.container.title
                            }}</span>
                            <span
                                v-if="row.info.unread > 0"
                                class="flex-none px-[0.15rem] text-[0.6875rem]/[1.25rem] font-semibold text-foreground tabular-nums"
                                >{{ row.info.unread }}</span
                            >
                        </button>
                    </li>
                </ul>
            </div>
        </ScrollArea>
    </div>
</template>
