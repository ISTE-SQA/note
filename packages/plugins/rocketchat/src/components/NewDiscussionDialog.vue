<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { ScrollArea } from "@note/ui/scroll-area";
import { Textarea } from "@note/ui/textarea";
import PeoplePicker from "./PeoplePicker.vue";
import type { ContainerContext } from "@note/plugin-api";
import { ref, watch } from "vue";

/**
 * Starting a discussion under a room (§7.7).
 *
 * A discussion is RocketChat's answer to the tangent that would otherwise take a channel over: it is
 * a **room of its own** that keeps a pointer back to where it came from, which is what makes it
 * different from a thread — a thread stays inside the message it answers and a discussion has its own
 * transcript, its own members and its own place in the rail.
 *
 * Two things are deliberately not asked here:
 *
 * - **whether it is private.** A discussion inherits that from the room it hangs off, which is
 *   RocketChat's rule and the right one: a private group's tangent must not become a public channel
 *   because somebody left a switch alone;
 * - **the name's spelling.** `t_name` is a display name, not a slug — RocketChat generates the slug —
 *   so unlike a channel this takes spaces and punctuation exactly as they were typed.
 */
const props = defineProps<{
    ctx: ContainerContext;
    open: boolean;
    /** The room it hangs off — the container the permission check is about. */
    roomId: string;
    /** Its name, for the sentence that says where this is going. */
    roomTitle: string;
    /** The server the people are mirrored under, for the picker. */
    serverId: string;
    /**
     * The message it is being started *from*, when it is being started from one — RocketChat's `pmid`.
     * The channel then carries a notice pointing at where the conversation went, which is the whole
     * value of starting one from a message rather than beside it.
     */
    fromMessageId?: string;
    /** That message's first line, so the dialog can say which one it means. */
    fromPreview?: string;
}>();

const emit = defineEmits<{
    "update:open": [open: boolean];
    created: [{ roomId: string; containerId?: string }];
}>();

const name = ref("");
const message = ref("");
const members = ref<string[]>([]);
const busy = ref(false);
const failure = ref("");

watch(
    () => props.open,
    (open) => {
        if (open) {
            // The message it came from is the obvious name for it, which is what RocketChat's own
            // dialog does — and a name that is already right is a dialog somebody can press Enter on.
            name.value = props.fromPreview?.slice(0, 80) ?? "";
            message.value = "";
            members.value = [];
            failure.value = "";
        }
    }
);

async function create(): Promise<void> {
    const wanted = name.value.trim();
    if (!wanted || busy.value) {
        return;
    }
    busy.value = true;
    failure.value = "";
    try {
        const answer = (await props.ctx.rpc({
            containerId: props.roomId,
            action: "createDiscussion",
            payload: {
                name: wanted,
                message: message.value.trim(),
                parentMessageId: props.fromMessageId ?? "",
                members: members.value
            }
        })) as { roomId?: string; containerId?: string };
        if (!answer?.roomId) {
            throw new Error("RocketChat did not say which room the discussion is in");
        }
        emit("update:open", false);
        emit("created", { roomId: answer.roomId, containerId: answer.containerId });
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <Dialog :open="open" @update:open="emit('update:open', $event)">
        <DialogContent class="flex max-h-[80vh] flex-col gap-4 sm:max-w-md" data-testid="chat-new-discussion">
            <DialogHeader>
                <DialogTitle>New discussion</DialogTitle>
                <DialogDescription>Hangs off {{ roomTitle }}, and is as private as it is.</DialogDescription>
            </DialogHeader>

            <form class="flex min-h-0 flex-col" @submit.prevent="create">
                <!-- The dialog is only *max*-height, so the viewport's `100%` has nothing definite to resolve
                     against and the form drew at full length over the footer in a short window. The bound
                     is on the viewport, in `vh`: the dialog's 80vh less its header, footer and gaps. -->
                <ScrollArea class="min-h-0 flex-1 [&>[data-slot=scroll-area-viewport]]:max-h-[calc(80vh-12rem)]">
                    <!--
                        `pl-[3px]` is the focus ring, not a margin. Every ring in `@note/ui` is 3px and
                        **outset**, so a field whose left edge is the scroller's left edge loses that
                        side of it — and a ring round on three sides and flat on the fourth reads as
                        the *input* being cut off, which is how this was reported. `pr-1` was already
                        doing the same job on the other side, for the scrollbar.
                    -->
                    <div class="flex flex-col gap-4 pr-1 pl-[3px]">
                        <!-- Which message it came from, when it came from one. Said here because it is
                             the one fact this dialog carries that the person cannot see behind it. -->
                        <p
                            v-if="fromPreview"
                            class="rounded-md border border-border bg-muted/40 px-2 py-1.5 text-[0.8125rem] text-muted-foreground"
                        >
                            Started from “{{ fromPreview }}”
                        </p>

                        <div class="flex flex-col gap-1.5">
                            <Label for="chat-discussion-name">Name</Label>
                            <Input
                                id="chat-discussion-name"
                                v-model="name"
                                autocomplete="off"
                                placeholder="What it is about"
                                data-testid="chat-new-discussion-name"
                            />
                        </div>

                        <div class="flex flex-col gap-1.5">
                            <Label for="chat-discussion-message">First message</Label>
                            <Textarea
                                id="chat-discussion-message"
                                v-model="message"
                                class="min-h-20 text-[0.8125rem]"
                                placeholder="Optional. Posted as the first thing said in it."
                            />
                        </div>

                        <div class="flex flex-col gap-1.5">
                            <Label>People</Label>
                            <PeoplePicker v-model="members" :ctx="ctx" :server-id="serverId" />
                        </div>

                        <p v-if="failure" class="text-[0.8125rem] text-destructive">{{ failure }}</p>
                    </div>
                </ScrollArea>
            </form>

            <DialogFooter>
                <Button type="button" variant="ghost" :disabled="busy" @click="emit('update:open', false)">
                    Cancel
                </Button>
                <Button
                    type="button"
                    :disabled="busy || !name.trim()"
                    data-testid="chat-new-discussion-create"
                    @click="create"
                >
                    {{ busy ? "Starting it…" : "Start" }}
                </Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
</template>
