<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Checkbox } from "@note/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { ScrollArea } from "@note/ui/scroll-area";
import { Textarea } from "@note/ui/textarea";
import RoomFace from "./RoomFace.vue";
import { readRoom } from "../lib/config";
import { forwardTargets, type ForwardTarget } from "../lib/forward";
import { convert } from "../lib/outbound";
import { forwardText } from "../lib/quote";
import { everyChild, type ContainerContext } from "@note/plugin-api";
import { computed, ref, shallowRef, watch } from "vue";

/**
 * Forwarding a message to other rooms (§7.7) — RocketChat's own "Forward message", from here.
 *
 * What is posted is what RocketChat's dialog posts: a quote link to the message on a line of its own,
 * with whatever was written to go with it underneath (`forwardText`). The server turns the link into
 * the quote card in every client, ours included — the mirror reads it back as an embed of the message
 * it quotes — so there is no forward object to invent and nothing that looks different from a forward
 * somebody made in RocketChat itself.
 *
 * **One `send` per room, through the room.** The platform checks this person may write in each room
 * the message goes to, exactly as it does for the composer, and the service posts it; nothing here
 * talks to RocketChat (D4). The agent has no way in: `send` is not a capability, and forwarding is a
 * button a person presses (CLAUDE.md §4.5).
 *
 * Only rooms on the **same server** are offered, because a quote is a link to that server's own
 * address and another server would post it as a plain link to a message its people cannot open.
 */
const props = defineProps<{
    ctx: ContainerContext;
    open: boolean;
    /** The server the message is on, whose rooms are the ones it can go to. */
    serverId: string;
    /** The address that server calls itself by — what the quote link has to be written against. */
    siteUrl: string;
    /** The message's upstream id. */
    messageId: string;
    /** Its first line and who said it, so the dialog can say which message it means. */
    preview: string;
    author: string;
    /** This account's handle, so a direct message is drawn with the other person's face. */
    self: string;
}>();

const emit = defineEmits<{ "update:open": [open: boolean] }>();

const rooms = shallowRef<ForwardTarget[]>([]);
const loading = ref(false);
const filter = ref("");
const chosen = ref<string[]>([]);
const comment = ref("");
const busy = ref(false);
const failure = ref("");

const shown = computed(() => forwardTargets(rooms.value, filter.value));

watch(
    () => props.open,
    (open) => {
        if (open) {
            filter.value = "";
            chosen.value = [];
            comment.value = "";
            failure.value = "";
            void load();
        }
    },
    { immediate: true }
);

/** Every room on the server, from its three sections. A room nobody can name is left out. */
async function load(): Promise<void> {
    loading.value = true;
    try {
        const sections = (await everyChild(props.ctx.containers, props.serverId)).filter(
            (entry) => entry.type === "rocketchat-group"
        );
        const pages = await Promise.all(sections.map((section) => everyChild(props.ctx.containers, section.id)));
        rooms.value = pages
            .flat()
            .filter((entry) => entry.type === "rocketchat-channel" && !entry.deletedAt)
            .map((container) => ({ container, info: readRoom(container) }))
            .filter((room) => room.info.channelId);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

function toggle(id: string, on: boolean): void {
    chosen.value = on ? [...chosen.value.filter((entry) => entry !== id), id] : chosen.value.filter((x) => x !== id);
}

function faceOf(room: ForwardTarget): InstanceType<typeof RoomFace>["$props"] {
    const base = { kind: room.info.kind, discussion: Boolean(room.info.parentRoomId) };
    if (room.info.kind !== "d") {
        return base;
    }
    const others = room.info.peer
        ? [room.info.peer]
        : room.info.members.filter((member) => member !== props.self).slice(0, 2);
    return { ...base, others, count: room.info.memberCount, name: room.container.title };
}

/**
 * Posts it into each chosen room, one after another — a burst at somebody else's rate limiter is
 * how half of them fail. A room that refuses is said by name and stays chosen, so pressing Forward
 * again sends it only where it did not go.
 */
async function forward(): Promise<void> {
    if (busy.value || chosen.value.length === 0) {
        return;
    }
    busy.value = true;
    failure.value = "";
    const markdown = forwardText(props.siteUrl, props.messageId, convert(comment.value));
    const titleOf = (id: string) => rooms.value.find((entry) => entry.container.id === id)?.container.title ?? id;
    const sent: string[] = [];
    const failed: string[] = [];
    let reason = "";
    for (const id of chosen.value) {
        try {
            await props.ctx.rpc({ containerId: id, action: "send", payload: { markdown } });
            sent.push(id);
        } catch (error) {
            failed.push(id);
            reason ||= error instanceof Error ? error.message : String(error);
        }
    }
    busy.value = false;
    if (failed.length === 0) {
        props.ctx.ui.toast(
            sent.length === 1 ? `Forwarded to ${titleOf(sent[0]!)}` : `Forwarded to ${sent.length} rooms`,
            { kind: "success" }
        );
        emit("update:open", false);
        return;
    }
    chosen.value = failed;
    failure.value = `Not forwarded to ${failed.map(titleOf).join(", ")}: ${reason}`;
}
</script>

<template>
    <Dialog :open="open" @update:open="emit('update:open', $event)">
        <DialogContent class="flex max-h-[80vh] flex-col gap-4 sm:max-w-md" data-testid="chat-forward">
            <DialogHeader>
                <DialogTitle>Forward message</DialogTitle>
                <DialogDescription>Posted as a quote in each room you pick.</DialogDescription>
            </DialogHeader>

            <p
                class="line-clamp-3 rounded-md border border-border bg-muted/40 px-2 py-1.5 text-[0.8125rem] text-muted-foreground"
                data-testid="chat-forward-preview"
            >
                <span v-if="author" class="font-medium text-foreground">{{ author }}: </span>{{ preview }}
            </p>

            <form class="flex min-h-0 flex-1 flex-col gap-3" @submit.prevent="forward">
                <Input
                    v-model="filter"
                    autocomplete="off"
                    placeholder="Find a room or a person"
                    aria-label="Find a room"
                    data-testid="chat-forward-filter"
                />
                <!-- Bounded in `vh`, as the discussion dialog's form is: the dialog is only max-height, so a
                     percentage has nothing to resolve against. -->
                <ScrollArea class="min-h-0 flex-1 [&>[data-slot=scroll-area-viewport]]:max-h-[calc(80vh-22rem)]">
                    <ul class="flex flex-col pr-1 pl-[3px]" data-testid="chat-forward-rooms">
                        <li
                            v-if="loading && rooms.length === 0"
                            class="px-2 py-1.5 text-[0.8125rem] text-muted-foreground"
                        >
                            Loading rooms…
                        </li>
                        <li v-else-if="shown.length === 0" class="px-2 py-1.5 text-[0.8125rem] text-muted-foreground">
                            No room matches.
                        </li>
                        <li v-for="room in shown" :key="room.container.id">
                            <label
                                class="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[0.8125rem] hover:bg-accent"
                                :data-room="room.container.title"
                            >
                                <Checkbox
                                    :model-value="chosen.includes(room.container.id)"
                                    @update:model-value="toggle(room.container.id, $event === true)"
                                />
                                <RoomFace v-bind="faceOf(room)" />
                                <span class="min-w-0 flex-1 truncate">{{ room.container.title }}</span>
                            </label>
                        </li>
                    </ul>
                </ScrollArea>

                <div class="flex flex-col gap-1.5">
                    <Label for="chat-forward-comment">Message</Label>
                    <Textarea
                        id="chat-forward-comment"
                        v-model="comment"
                        class="min-h-16 text-[0.8125rem]"
                        placeholder="Optional. Posted under the quote."
                        data-testid="chat-forward-comment"
                    />
                </div>

                <p v-if="failure" class="text-[0.8125rem] text-destructive">{{ failure }}</p>
            </form>

            <DialogFooter>
                <Button type="button" variant="ghost" :disabled="busy" @click="emit('update:open', false)">
                    Cancel
                </Button>
                <Button
                    type="button"
                    :disabled="busy || chosen.length === 0"
                    data-testid="chat-forward-send"
                    @click="forward"
                >
                    {{ busy ? "Forwarding…" : chosen.length > 1 ? `Forward to ${chosen.length}` : "Forward" }}
                </Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
</template>
