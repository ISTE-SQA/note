<script setup lang="ts">
import { Input } from "@note/ui/input";
import { ScrollArea } from "@note/ui/scroll-area";
import { avatarColours, initialsOf } from "../lib/avatar";
import { faceBackground, pictureLoaded } from "../lib/face";
import { readAvatars, readSelf } from "../lib/config";
import { matchPeople } from "../lib/people";
import { everyChild } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onMounted, ref, shallowRef } from "vue";

/**
 * Who else is in the room being made — picked from the people this server has already mirrored (§7.9).
 *
 * From the mirror rather than from RocketChat's own user search, and that is a deliberate limit: the
 * mirror holds the people this account shares a room with, which is very nearly always who somebody
 * is putting in a new channel, and reaching upstream for a directory query would be a request per
 * keystroke against somebody else's server for a list that is already here. A colleague who is not in
 * it yet is invited from RocketChat, or by talking to them once.
 *
 * Nobody is required: the account making the room is in it whatever this says, so an empty list is a
 * room of one, which is a perfectly ordinary way to start a channel.
 */
const props = defineProps<{
    ctx: ContainerContext;
    /** The server container the people hang under, and the one their faces are reached through. */
    serverId: string;
    /** Handles, which is what RocketChat's create endpoints take. */
    modelValue: string[];
    /** How tall the list may grow before it scrolls. A dialog is not a page. */
    maxHeight?: string;
}>();

const emit = defineEmits<{ "update:modelValue": [string[]] }>();

interface Person {
    containerId: string;
    username: string;
    name: string;
}

const people = shallowRef<Person[]>([]);
const avatars = ref<Record<string, string>>({});
const filter = ref("");
const loading = ref(true);

const chosen = computed(() => new Set(props.modelValue));

/** The matches drawn, and how many there are in all — the rest are behind "keep typing" (`lib/people.ts`). */
const matched = computed(() => matchPeople(people.value, filter.value, chosen.value));
const shown = computed(() => matched.value.rows);

function toggle(username: string): void {
    emit(
        "update:modelValue",
        chosen.value.has(username)
            ? props.modelValue.filter((entry) => entry !== username)
            : [...props.modelValue, username]
    );
}

function faceOf(username: string): string {
    const blobId = avatars.value[username];
    return blobId ? props.ctx.blobs.contentUrl(blobId, props.serverId) : "";
}

onMounted(async () => {
    try {
        const server = await props.ctx.containers.get(props.serverId);
        avatars.value = readAvatars(server);
        // Us, off the same container the faces came from: this account is in the room by construction,
        // so offering to add it is offering a tick that changes nothing.
        const me = readSelf(server);
        const sections = await props.ctx.containers.children(props.serverId, { limit: 20 });
        const folder = sections.items.find((entry: Container) => entry.type === "rocketchat-people");
        if (!folder) {
            people.value = [];
            return;
        }
        // The whole folder: somebody past its first page could not be found by typing their name.
        people.value = (await everyChild(props.ctx.containers, folder.id))
            .filter((entry: Container) => entry.type === "rocketchat-user")
            .map((entry: Container) => {
                const config = (entry.config as Record<string, unknown> | null) ?? {};
                return {
                    containerId: entry.id,
                    username: typeof config.username === "string" ? config.username : "",
                    name: typeof config.name === "string" ? config.name : entry.title
                };
            })
            .filter((person) => person.username && person.username !== me)
            .sort((left, right) =>
                (left.name || left.username).localeCompare(right.name || right.username, undefined, {
                    sensitivity: "base"
                })
            );
    } catch {
        // A room can be made without anybody in it, so a people folder that will not load costs the
        // picker and not the dialog.
        people.value = [];
    } finally {
        loading.value = false;
    }
});
</script>

<template>
    <div class="flex flex-col gap-2">
        <Input
            v-model="filter"
            class="h-8 text-[0.8125rem]"
            type="search"
            placeholder="Search people"
            aria-label="Search people"
        />
        <p v-if="loading" class="px-1 text-[0.8125rem] text-muted-foreground select-none">Loading…</p>
        <p v-else-if="people.length === 0" class="px-1 text-[0.8125rem] text-muted-foreground">
            Nobody has been mirrored from this server yet. The room can be made without anybody in it.
        </p>
        <p v-else-if="shown.length === 0" class="px-1 text-[0.8125rem] text-muted-foreground">
            Nobody matches “{{ filter }}”.
        </p>
        <!-- The bound is on the viewport, not the root: a max-height box gives the viewport's `100%`
             nothing definite to resolve against, so the list drew at full length over what followed
             it and never scrolled. -->
        <ScrollArea
            v-else
            class="rounded-md border border-border [&>[data-slot=scroll-area-viewport]]:max-h-(--people-max)"
            :style="{ '--people-max': maxHeight ?? '11rem' }"
        >
            <ul class="list-none p-1">
                <li v-for="person in shown" :key="person.containerId">
                    <button
                        class="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 px-2 py-1 text-left hover:bg-accent hover:text-accent-foreground data-[chosen]:bg-secondary data-[chosen]:text-secondary-foreground"
                        type="button"
                        role="checkbox"
                        :aria-checked="chosen.has(person.username)"
                        :data-chosen="chosen.has(person.username) || undefined"
                        @click="toggle(person.username)"
                    >
                        <span
                            class="relative flex size-6 flex-none items-center justify-center overflow-hidden rounded-[calc(var(--radius)-3px)] text-[0.625rem] font-semibold"
                            :style="{
                                background: faceBackground(
                                    faceOf(person.username),
                                    avatarColours(person.username, person.name).background
                                ),
                                color: avatarColours(person.username, person.name).foreground
                            }"
                            aria-hidden="true"
                        >
                            {{ initialsOf(person.name, person.username) }}
                            <img
                                v-if="faceOf(person.username)"
                                class="absolute inset-0 size-full object-cover"
                                :src="faceOf(person.username)"
                                alt=""
                                @load="pictureLoaded(faceOf(person.username))"
                            />
                        </span>
                        <span class="min-w-0 flex-1 truncate text-[0.8125rem]">{{
                            person.name || person.username
                        }}</span>
                        <span class="flex-none text-[0.75rem] text-muted-foreground">@{{ person.username }}</span>
                        <!-- The tick rather than a checkbox: the whole row is the control, and a
                             checkbox beside a row that is also clickable reads as two of them. -->
                        <svg
                            v-if="chosen.has(person.username)"
                            class="flex-none"
                            viewBox="0 0 24 24"
                            width="14"
                            height="14"
                            aria-hidden="true"
                        >
                            <path
                                d="m20 6-11 11-5-5"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="2.5"
                                stroke-linecap="round"
                                stroke-linejoin="round"
                            />
                        </svg>
                    </button>
                </li>
            </ul>
        </ScrollArea>
        <p v-if="!loading && matched.total > shown.length" class="px-1 text-[0.75rem] text-muted-foreground">
            {{ matched.total - shown.length }} more — keep typing to find them.
        </p>
        <p v-if="modelValue.length > 0" class="px-1 text-[0.75rem] text-muted-foreground">
            {{ modelValue.length }} {{ modelValue.length === 1 ? "person" : "people" }} will be added.
        </p>
    </div>
</template>
