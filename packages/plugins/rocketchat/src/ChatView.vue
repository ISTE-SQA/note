<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import Conversation from "./Conversation.vue";
import RoomMark from "./RoomMark.vue";
import { sectionsOf, unreadIn, type GroupedRooms } from "./rooms";
import { startChatDrag } from "./drag";
import { containerFromDrag, isContainerDrag } from "@note/editor-document";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onMounted, ref, shallowRef, useTemplateRef } from "vue";

/**
 * A RocketChat server, or one section of one: the rooms on the left, the conversation on the right
 * (§7.7).
 *
 * The same component draws both, because they are the same thing at two scopes — the server's view is
 * the whole rail, a section's view is that section's rows and nothing else. That is what makes the
 * folders in the tree worth opening: a section is a place you can be, with the layout you already
 * know, rather than a label on a group of rows.
 *
 * The **conversation is drawn here**, inside this view, rather than by asking the shell for a second
 * pane — the same line the mail list draws (§7.6). A plugin arranging its own surface is entitled to;
 * a plugin deciding where its successor goes in the shell's layout is not. `ui.open` remains the only
 * way out into a tab, and is what a pane too narrow for two columns gets instead.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const groups = shallowRef<GroupedRooms[]>([]);
const loading = ref(true);
const failure = ref("");
const refreshing = ref(false);

/** Everything this view is *doing* lives in the view, so splitting a pane does not reset it. */
const selected = props.ctx.view.ref<string | undefined>("selected", undefined);
const filter = props.ctx.view.ref("filter", "");
const railWidth = props.ctx.view.ref("railWidth", 260);
const collapsed = props.ctx.view.ref<string[]>("collapsed", []);

const paneEl = ref<HTMLElement>();
const paneWidth = ref(0);

/** Below this the pane holds one column, and a room opens in a tab of its own instead. */
const SPLIT_AT = 820;
const MIN_RAIL = 200;
const MIN_ROOM = 380;
const STEP = 24;

const isSection = computed(() => props.ctx.container.value.type === "rocketchat-group");
const only = computed(() =>
    isSection.value
        ? ((props.ctx.container.value.config as Record<string, unknown> | null)?.group as string)
        : undefined
);
const sections = computed(() => sectionsOf(groups.value, { filter: filter.value, only: only.value }));
const canSplit = computed(() => paneWidth.value >= SPLIT_AT);
const showing = computed(() => (canSplit.value ? selected.value : undefined));
const anyRooms = computed(() => groups.value.some((group) => group.rooms.length > 0));

async function load(): Promise<void> {
    failure.value = "";
    try {
        const own = props.ctx.container.value;
        if (isSection.value) {
            const page = await props.ctx.containers.children(own.id, { limit: 300 });
            groups.value = [{ container: own, rooms: page.items.filter((item) => item.type === "rocketchat-channel") }];
        } else {
            const page = await props.ctx.containers.children(own.id, { limit: 100 });
            const sections = page.items.filter((item) => item.type === "rocketchat-group");
            groups.value = await Promise.all(
                sections.map(async (container) => ({
                    container,
                    rooms: (await props.ctx.containers.children(container.id, { limit: 300 })).items.filter(
                        (item) => item.type === "rocketchat-channel"
                    )
                }))
            );
        }
        // A room that has gone — left, or closed upstream — must not stay selected with an empty
        // conversation beside it.
        if (selected.value && !groups.value.some((group) => group.rooms.some((room) => room.id === selected.value))) {
            selected.value = undefined;
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

async function refresh(): Promise<void> {
    refreshing.value = true;
    try {
        await props.ctx.rpc({ containerId: props.ctx.containerId, action: "refresh" });
        await load();
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        refreshing.value = false;
    }
}

function openRoom(room: Container): void {
    if (canSplit.value) {
        selected.value = room.id;
        return;
    }
    props.ctx.ui.open(room.id);
}

function toggleSection(group: string): void {
    collapsed.value = collapsed.value.includes(group)
        ? collapsed.value.filter((entry) => entry !== group)
        : [...collapsed.value, group];
}

function isCollapsed(group: string): boolean {
    return collapsed.value.includes(group);
}

/** The section's own container, so its heading can open it as a place of its own. */
function sectionContainer(group: string): Container | undefined {
    return groups.value.find((entry) => {
        const config = (entry.container.config as Record<string, unknown> | null) ?? {};
        return config.group === group;
    })?.container;
}

/**
 * The separator between the rail and the conversation, as a handle — the same control the mail list
 * has, for the same reason: a column that is right on a laptop is a third of a wide monitor. Pointer
 * events with capture, because capture is what keeps the drag alive once the pointer leaves the strip.
 */
const dragging = ref(false);

function clampWidth(px: number): number {
    const room = paneWidth.value || px + MIN_ROOM;
    return Math.max(MIN_RAIL, Math.min(px, room - MIN_ROOM));
}

function startResize(event: PointerEvent): void {
    const handle = event.currentTarget as HTMLElement;
    const startX = event.clientX;
    const startWidth = railWidth.value;
    handle.setPointerCapture(event.pointerId);
    dragging.value = true;

    const move = (moved: PointerEvent): void => {
        railWidth.value = clampWidth(startWidth + (moved.clientX - startX));
    };
    const stop = (): void => {
        dragging.value = false;
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", stop);
        handle.removeEventListener("pointercancel", stop);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
    event.preventDefault();
}

/** The keyboard half of the same control: a separator nobody can reach with a key is not a control. */
function nudge(by: number): void {
    railWidth.value = clampWidth(railWidth.value + by);
}

onMounted(() => {
    void load();
    const stop = props.ctx.containers.onChanged((event) => {
        // A new room, a renamed one, a changed unread count: all of them arrive as a change under
        // this server or one of its sections.
        const known =
            event.parentId === props.ctx.containerId ||
            groups.value.some((group) => group.container.id === event.parentId);
        if (known) {
            void load();
        }
    });
    props.ctx.onDispose(stop);

    // The pane's own width, not the window's: this view is as often half a screen as all of it.
    const observer = new ResizeObserver((entries) => {
        paneWidth.value = entries[0]?.contentRect.width ?? 0;
    });
    if (paneEl.value) {
        paneWidth.value = paneEl.value.getBoundingClientRect().width;
        observer.observe(paneEl.value);
    }
    props.ctx.onDispose(() => observer.disconnect());
});
/**
 * A container dropped on the **rest of the pane** — the room list, the space under it, the splitter.
 *
 * The conversation takes its own drops and this stands back for it (`defaultPrevented`); what is left
 * is the half of the view that is a list of rooms, and a drag that ends there still means the message
 * being written in the room that is open. The frame is drawn over the conversation rather than under
 * the pointer, because that is where the container is about to go.
 *
 * With no room open there is no message to add to, so this refuses and the shell's pane takes the
 * drop back: it opens what was dragged, which is the only thing left that a drop here could mean.
 */
interface ConversationBox {
    accept(containerId: string, mode: "embed" | "link"): Promise<void>;
}
const conversation = useTemplateRef<ConversationBox>("conversation");
const dropping = ref(false);

function overDrop(event: DragEvent): void {
    if (event.defaultPrevented || !showing.value || !isContainerDrag(event)) {
        return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = event.shiftKey ? "link" : "copy";
    }
    dropping.value = true;
}

/** Leaving for a child element is not leaving, or the frame flickers across every row. */
function leaveDrop(event: DragEvent): void {
    const to = event.relatedTarget as Node | null;
    if (!to || !(event.currentTarget as HTMLElement).contains(to)) {
        dropping.value = false;
    }
}

async function onDrop(event: DragEvent): Promise<void> {
    dropping.value = false;
    if (event.defaultPrevented) {
        return;
    }
    const dropped = containerFromDrag(event);
    if (!dropped) {
        return;
    }
    event.preventDefault();
    await conversation.value?.accept(dropped.containerId, dropped.mode);
}
</script>

<template>
    <div
        ref="paneEl"
        class="chat-pane flex h-full min-h-0 text-[0.875rem] text-foreground"
        :data-split="canSplit ? '' : undefined"
        data-slot="chat-view"
        @dragover="overDrop"
        @dragleave="leaveDrop"
        @drop="onDrop"
    >
        <!-- A column of its own width wherever there is room for a conversation beside it, and the
             whole pane where there is not. -->
        <nav
            class="chat-rail flex min-w-0 flex-1 flex-col overflow-y-auto pb-3"
            :style="canSplit ? { flex: `0 0 ${railWidth}px` } : undefined"
            aria-label="Rooms"
        >
            <header
                class="sticky top-0 z-1 flex flex-none items-center gap-2 border-b border-border bg-background px-3 [block-size:var(--chat-head)]"
            >
                <Input
                    v-model="filter"
                    class="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-[0.6rem] text-[0.8125rem]"
                    type="search"
                    placeholder="Search rooms"
                    aria-label="Search rooms"
                />
                <Button
                    class="chat-icon-button size-8 text-muted-foreground"
                    variant="ghost"
                    size="icon"
                    type="button"
                    :disabled="refreshing"
                    :data-busy="refreshing || undefined"
                    aria-label="Check for new messages now"
                    data-tip="Check now — the server checks on its own every half minute"
                    @click="refresh"
                >
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                        <path
                            d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                </Button>
            </header>

            <p v-if="failure" class="mt-[0.4rem] px-4 text-destructive">{{ failure }}</p>
            <p v-else-if="loading" class="mt-[0.4rem] px-4 text-muted-foreground">Loading…</p>
            <p v-else-if="!anyRooms" class="mt-[0.4rem] px-4 text-muted-foreground">
                Nothing mirrored yet. “Check now” asks the server for the rooms this account is in.
            </p>
            <p v-else-if="sections.length === 0" class="mt-[0.4rem] px-4 text-muted-foreground">
                No room matches “{{ filter }}”.
            </p>

            <!--
                A section's heading is a heading *among* others: it separates this group of rooms from
                the next one and folds it away when you want the next one nearer. Opened on its own —
                which is what a `rocketchat-group` container is — there is no next one. The heading
                then labels the only thing on screen, with the tab above already carrying that name,
                and its one control folds the view into an empty rail with a title on it.

                So the rail is the rooms, and nothing else.
            -->
            <!--
                `px-1.5` is the sidebar's gutter (`ContainerTree.vue`), and it is here for the same
                reason: a selected row is a filled, rounded box, and a rounded box that touches both
                walls of its column reads as a band across the rail with two corners cut off it. The
                rooms are the same kind of list as the tree beside them and are indented the same
                amount, so the two columns line up when they are on screen together.
            -->
            <section
                v-for="section in sections"
                :key="section.group"
                class="px-1.5"
                :class="isSection ? 'mt-1' : 'mt-2'"
            >
                <div v-if="!isSection" class="group/section flex items-center gap-1 px-0.5">
                    <button
                        class="flex flex-1 cursor-pointer items-center gap-[0.35rem] rounded-md border-0 bg-none px-[0.4rem] py-1 text-left text-[0.75rem] font-semibold tracking-[0.04em] text-muted-foreground uppercase hover:text-foreground"
                        type="button"
                        :aria-expanded="!isCollapsed(section.group)"
                        @click="toggleSection(section.group)"
                    >
                        <span
                            class="inline-block text-[0.7rem] transition-transform duration-[120ms] ease-in-out data-[open]:rotate-90"
                            :data-open="!isCollapsed(section.group) || undefined"
                            aria-hidden="true"
                            >▸</span
                        >
                        {{ section.title }}
                        <span
                            v-if="isCollapsed(section.group) && unreadIn(section) > 0"
                            class="px-[0.15rem] text-[0.6875rem]/[1.25rem] font-semibold text-muted-foreground tabular-nums group-data-[unread]/room:text-foreground"
                            >{{ unreadIn(section) }}</span
                        >
                    </button>
                    <!-- A section is a container: it can be opened, and then it is this view again
                         with only these rooms in it. -->
                    <Button
                        v-if="!isSection && sectionContainer(section.group)"
                        class="chat-icon-button size-8 text-muted-foreground opacity-0 group-hover/section:opacity-100 focus-visible:opacity-100"
                        variant="ghost"
                        size="icon"
                        type="button"
                        :aria-label="`Open ${section.title} in a tab`"
                        :data-tip="`Open ${section.title} in a tab`"
                        @click="ctx.ui.open(sectionContainer(section.group)!.id)"
                    >
                        <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                            <path
                                d="M14 3h7v7M21 3l-9 9M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="2"
                                stroke-linecap="round"
                                stroke-linejoin="round"
                            />
                        </svg>
                    </Button>
                </div>

                <ul v-if="isSection || !isCollapsed(section.group)" class="mt-[0.1rem] list-none p-0">
                    <li v-for="row in section.rooms" :key="row.container.id">
                        <button
                            class="group/room flex w-full cursor-pointer items-center gap-[0.45rem] rounded-md border-0 px-2 py-[0.3rem] text-left hover:bg-accent hover:text-accent-foreground data-[selected]:bg-secondary data-[selected]:font-medium data-[selected]:text-secondary-foreground"
                            type="button"
                            draggable="true"
                            :data-selected="row.container.id === showing || undefined"
                            :data-unread="row.info.unread > 0 || undefined"
                            :aria-current="row.container.id === showing ? 'true' : undefined"
                            @click="openRoom(row.container)"
                            @dragstart="startChatDrag($event, row.container.id, row.container.title)"
                        >
                            <RoomMark
                                class="inline-flex w-4 flex-none items-center justify-center text-muted-foreground"
                                :kind="row.info.kind"
                                :discussion="Boolean(row.info.parentRoomId)"
                            />
                            <span class="min-w-0 flex-1 truncate group-data-[unread]/room:font-bold">{{
                                row.container.title
                            }}</span>
                            <span
                                v-if="row.info.unread > 0"
                                class="px-[0.15rem] text-[0.6875rem]/[1.25rem] font-semibold text-muted-foreground tabular-nums group-data-[unread]/room:text-foreground"
                                >{{ row.info.unread }}</span
                            >
                        </button>
                    </li>
                </ul>
            </section>
        </nav>

        <div
            v-if="canSplit"
            class="chat-splitter relative w-px flex-none touch-none cursor-col-resize self-stretch bg-border focus-visible:outline-none"
            :data-dragging="dragging || undefined"
            role="separator"
            aria-orientation="vertical"
            :aria-valuenow="Math.round(railWidth)"
            aria-label="Resize the room list"
            tabindex="0"
            @pointerdown="startResize"
            @keydown.left.prevent="nudge(-STEP)"
            @keydown.right.prevent="nudge(STEP)"
        ></div>

        <div v-if="showing" class="relative flex min-h-0 min-w-0 flex-1">
            <Conversation ref="conversation" :key="showing" :ctx="ctx" :room-id="showing" class="min-w-0 flex-1" />

            <!-- Where a drop on the room list is about to land. `pointer-events-none`, so the
                 conversation underneath is still what receives the drop it takes for itself. -->
            <div
                v-if="dropping"
                class="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-lg border-2 border-dashed border-primary bg-[color-mix(in_oklab,var(--primary)_12%,transparent)] text-[0.875rem] font-medium text-primary"
                data-slot="chat-drop"
            >
                Add to your message — hold shift for a reference
            </div>
        </div>
        <p v-else-if="canSplit && anyRooms" class="flex-1 self-center text-center text-muted-foreground">
            Pick a room on the left.
        </p>
    </div>
</template>
