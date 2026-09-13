<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { ScrollArea } from "@note/ui/scroll-area";
import { Switch } from "@note/ui/switch";
import PeoplePicker from "./PeoplePicker.vue";
import { roomName } from "../lib/rooms";
import type { ContainerContext } from "@note/plugin-api";
import { computed, ref, watch } from "vue";

/**
 * Making a channel (§7.7).
 *
 * The one room somebody starts from nothing — a direct message is opened by picking a person and a
 * discussion hangs off a room that exists, so this is the only creation that begins with a blank
 * name. It is why the button lives on the **rail**, above the list of rooms: that is the thing this
 * adds to.
 *
 * **It is not a container the tree makes.** `rocketchat-channel` is `creatableIn: ["rocketchat-group"]`
 * for the mirror's benefit and `offered: false` for everybody else's — a channel that existed here and
 * not on the server would be a folder pretending to be a conversation. So this asks RocketChat, and
 * the room arrives the way every other room does: the mirror sees it and files it.
 */
const props = defineProps<{
    ctx: ContainerContext;
    open: boolean;
    /** The server container the channel is made on — what the permission check is about. */
    serverId: string;
}>();

const emit = defineEmits<{
    "update:open": [open: boolean];
    /** Made, and mirrored: the room's container id when the pass that followed found it. */
    created: [{ roomId: string; containerId?: string }];
}>();

const typed = ref("");
const topic = ref("");
const isPrivate = ref(false);
const members = ref<string[]>([]);
const busy = ref(false);
const failure = ref("");

/** What RocketChat will actually be asked for — shown, not applied silently (`roomName`). */
const name = computed(() => roomName(typed.value));
const corrected = computed(() => name.value.length > 0 && name.value !== typed.value.trim());

watch(
    () => props.open,
    (open) => {
        if (open) {
            typed.value = "";
            topic.value = "";
            isPrivate.value = false;
            members.value = [];
            failure.value = "";
        }
    }
);

async function create(): Promise<void> {
    if (!name.value || busy.value) {
        return;
    }
    busy.value = true;
    failure.value = "";
    try {
        const answer = (await props.ctx.rpc({
            containerId: props.serverId,
            action: "createChannel",
            payload: {
                name: name.value,
                private: isPrivate.value,
                topic: topic.value.trim(),
                members: members.value
            }
        })) as { roomId?: string; containerId?: string };
        if (!answer?.roomId) {
            throw new Error("RocketChat did not say which room it made");
        }
        emit("update:open", false);
        emit("created", { roomId: answer.roomId, containerId: answer.containerId });
    } catch (error) {
        /*
         * In the dialog rather than in a toast, and beside the boxes rather than over them: what
         * usually goes wrong here is the *name* — already taken, or refused by a server whose rules
         * are wider or narrower than `roomName` assumes — and a failure that closes the form takes
         * the topic and the people with it as well.
         *
         * The words are the platform's rather than RocketChat's. A plugin service's own message is
         * not forwarded (`plugins/registry.ts` answers "the service refused that action"), so this
         * says that something was refused and the person changes the name, which is the action that
         * fixes it either way.
         */
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <Dialog :open="open" @update:open="emit('update:open', $event)">
        <DialogContent class="flex max-h-[80vh] flex-col gap-4 sm:max-w-md" data-testid="chat-new-channel">
            <DialogHeader>
                <DialogTitle>New channel</DialogTitle>
                <DialogDescription>
                    Made on the chat server. It appears here as soon as the mirror sees it, which is straight away.
                </DialogDescription>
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
                        <div class="flex flex-col gap-1.5">
                            <Label for="chat-channel-name">Name</Label>
                            <Input
                                id="chat-channel-name"
                                v-model="typed"
                                autocomplete="off"
                                placeholder="release-planning"
                                data-testid="chat-new-channel-name"
                            />
                            <p v-if="corrected" class="text-[0.75rem] text-muted-foreground">
                                It will be called <strong class="font-semibold text-foreground">#{{ name }}</strong> —
                                RocketChat does not allow spaces or punctuation in a room's name.
                            </p>
                        </div>

                        <label class="flex cursor-pointer items-center justify-between gap-3">
                            <span class="flex flex-col gap-0.5">
                                <span class="text-sm leading-none font-medium">Private</span>
                                <span class="text-[0.75rem] text-muted-foreground">
                                    Only the people in it can find it or read it.
                                </span>
                            </span>
                            <Switch v-model="isPrivate" data-testid="chat-new-channel-private" />
                        </label>

                        <div class="flex flex-col gap-1.5">
                            <Label for="chat-channel-topic">Topic</Label>
                            <Input
                                id="chat-channel-topic"
                                v-model="topic"
                                autocomplete="off"
                                placeholder="What it is for. Optional."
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
                <Button type="button" :disabled="busy || !name" data-testid="chat-new-channel-create" @click="create">
                    {{ busy ? "Making it…" : "Create" }}
                </Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
</template>
