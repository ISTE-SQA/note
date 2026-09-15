<script setup lang="ts">
import { Input } from "@note/ui/input";
import { ScrollArea } from "@note/ui/scroll-area";
import { avatarColours, initialsOf } from "../lib/avatar";
import { faceBackground, pictureLoaded } from "../lib/face";
import { whenLabel } from "../lib/config";
import { matchesThread, type ThreadRow } from "../lib/threads";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed } from "vue";

/**
 * The threads in this room: the front page of the threads panel.
 *
 * Threads and discussions are two panels and not two halves of one. They look alike in a list and are
 * not alike at all — a thread hangs off a message and stays in this room, a discussion *is* a room
 * with its own members and its own place in the rail — so a click on a row here keeps the transcript
 * beside it and a click in the other list changes what you are reading. One list with two headings
 * made that a thing to notice rather than a thing to know.
 *
 * **What it covers is what has been mirrored.** A thread is a message with replies hanging off it,
 * and both halves arrive with the room's history — so this lists the threads in the history that has
 * been fetched, exactly as the transcript draws the messages that have been fetched. It says so at
 * the bottom rather than implying otherwise by silence.
 */
const props = defineProps<{
    ctx: ContainerContext;
    threads: ThreadRow[];
    /** What has been typed into the box at the top of the panel. */
    filter: string;
    /** `username → blobId`, and the container the faces are reached through. */
    avatars: Record<string, string>;
    serverId: string;
    /** Whether the whole of this room has been mirrored, which is what makes the list complete. */
    complete: boolean;
}>();

const emit = defineEmits<{
    "update:filter": [value: string];
    /** Open this thread in the panel — the subpage. */
    open: [Container];
}>();

const rows = computed(() => props.threads.filter((row) => matchesThread(row, props.filter.trim())));

function faceOf(username: string): string {
    const blobId = props.avatars[username];
    return blobId && props.serverId ? props.ctx.blobs.contentUrl(blobId, props.serverId) : "";
}
</script>

<template>
    <div class="flex min-h-0 flex-1 flex-col">
        <!-- The same box the rail has, in the same place in its own column: a list you can be looking
             for something in is a list with a search box at the top of it. -->
        <div class="flex flex-none items-center gap-2 border-b border-border px-2 py-2">
            <Input
                :model-value="filter"
                class="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-[0.6rem] text-[0.8125rem]"
                type="search"
                placeholder="Search threads"
                aria-label="Search threads"
                data-testid="chat-thread-search"
                @update:model-value="emit('update:filter', String($event ?? ''))"
            />
        </div>

        <ScrollArea class="min-h-0 flex-1">
            <div class="px-1.5 py-2">
                <p v-if="threads.length === 0" class="px-2 py-1 text-[0.8125rem] text-muted-foreground">
                    Nothing has been answered in a thread here.
                </p>
                <p v-else-if="rows.length === 0" class="px-2 py-1 text-[0.8125rem] text-muted-foreground">
                    No thread matches “{{ filter }}”.
                </p>

                <ul class="list-none p-0">
                    <li v-for="row in rows" :key="row.container.id">
                        <button
                            class="flex w-full cursor-pointer items-start gap-2 rounded-md border-0 px-2 py-[0.4rem] text-left hover:bg-accent hover:text-accent-foreground"
                            type="button"
                            data-testid="chat-thread-row"
                            @click="emit('open', row.container)"
                        >
                            <span
                                class="relative mt-[0.1rem] flex size-7 flex-none items-center justify-center overflow-hidden rounded-[calc(var(--radius)-3px)] text-[0.6875rem] font-semibold"
                                :style="{
                                    background: faceBackground(
                                        faceOf(row.info.username),
                                        avatarColours(row.info.username, row.info.authorName).background
                                    ),
                                    color: avatarColours(row.info.username, row.info.authorName).foreground
                                }"
                                aria-hidden="true"
                            >
                                {{ initialsOf(row.info.authorName, row.info.username) }}
                                <img
                                    v-if="faceOf(row.info.username)"
                                    class="absolute inset-0 size-full object-cover"
                                    :src="faceOf(row.info.username)"
                                    alt=""
                                    @load="pictureLoaded(faceOf(row.info.username))"
                                />
                            </span>
                            <span class="flex min-w-0 flex-1 flex-col gap-[0.1rem]">
                                <span class="flex min-w-0 items-baseline gap-2">
                                    <span class="min-w-0 flex-1 truncate text-[0.8125rem] font-semibold">{{
                                        row.by
                                    }}</span>
                                    <span class="flex-none text-[0.6875rem] text-muted-foreground">{{
                                        whenLabel(row.lastAt)
                                    }}</span>
                                </span>
                                <!-- One line, because the panel's job here is to let somebody find the
                                     thread they mean, and a list of paragraphs is four rows a screen. -->
                                <span class="truncate text-[0.8125rem] text-muted-foreground">{{
                                    row.preview || "(no text)"
                                }}</span>
                                <span class="text-[0.75rem] text-primary">
                                    {{ row.replyCount }} {{ row.replyCount === 1 ? "reply" : "replies" }}
                                </span>
                            </span>
                        </button>
                    </li>
                </ul>

                <p v-if="!complete" class="mt-2 px-2 text-[0.75rem] text-muted-foreground opacity-70">
                    Threads from the history that has been read. Scroll the conversation up, or fetch the whole room,
                    for the rest.
                </p>
            </div>
        </ScrollArea>
    </div>
</template>
