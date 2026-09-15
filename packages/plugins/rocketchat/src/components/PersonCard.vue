<script setup lang="ts">
import StatusDot from "./StatusDot.vue";
import { avatarColours, initialsOf } from "../lib/avatar";
import { faceBackground, pictureLoaded } from "../lib/face";
import { Button } from "@note/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@note/ui/popover";
import { anchorAt } from "@note/ui/lib/anchor";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onMounted, ref, shallowRef } from "vue";

/**
 * Who that is, beside where you clicked (§7.7).
 *
 * A name in a transcript is a question — *who is this, are they here, can I talk to them* — and the
 * cheapest possible answer is the one that does not take the screen away from the conversation being
 * read. So a card next to the name, and the whole profile only if it is asked for: "Open" puts the
 * person in a tab of their own, where there is room for everything.
 *
 * It is drawn by the conversation rather than by each message so there is exactly one at a time, from
 * the rectangle of whichever name was clicked. That rectangle is now a **virtual anchor** (`anchorAt`)
 * rather than a `fixed` box placed by hand: the card used to compute its own `left`/`top` against two
 * window edges, with a hard-coded `height = 168` standing in for a measurement it could not take, so a
 * card whose person had a status line wrapped past the fold. floating-ui measures the real box and
 * flips it. The popover is portaled to the plugin's own root by the platform (`ConfigProvider
 * teleportTo`, ADR 0026), so the transcript's scroller still cannot clip it.
 */
const props = defineProps<{
    ctx: ContainerContext;
    containerId: string;
    /** Where the name is, in viewport coordinates. The card is laid beside it. */
    anchor: { x: number; y: number; width: number; height: number };
}>();

const emit = defineEmits<{ close: [] }>();

const person = shallowRef<Container>();
const failure = ref("");
const busy = ref(false);

/** The clicked name, as something floating-ui can position against. Read live: `anchor` is a prop. */
const reference = anchorAt(() => props.anchor);

const config = computed(() => (person.value?.config as Record<string, unknown> | null) ?? {});
const text = (key: string): string => (typeof config.value[key] === "string" ? (config.value[key] as string) : "");
const title = computed(() => text("name") || text("username") || person.value?.title || "");
const status = computed(() => text("status") || "offline");
const statusLabel = computed(
    () => ({ online: "Online", away: "Away", busy: "Busy", offline: "Offline" })[status.value] ?? "Offline"
);
const avatarUrl = computed(() =>
    text("avatarBlobId") && text("avatarIn") ? props.ctx.blobs.contentUrl(text("avatarBlobId"), text("avatarIn")) : ""
);
const colours = computed(() => avatarColours(text("username"), text("name")));
const self = computed(() => config.value.self === true);

onMounted(async () => {
    try {
        person.value = await props.ctx.containers.get(props.containerId);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    }
    // Escape and a click elsewhere are reka's now: `DismissableLayer` already does the `composedPath`
    // walk this needed to do by hand to work inside a shadow root, and it keeps a stack, so closing
    // this card no longer depends on nothing else being open in front of it.
});

function open(): void {
    // `exact` (ADR 0087): a person is not a place the chat client navigates to — its `reveal` says so
    // — and without this the click would put the client up first and the person's page beside it.
    props.ctx.ui.open(props.containerId, { exact: true });
    emit("close");
}

async function startChat(): Promise<void> {
    if (busy.value) {
        return;
    }
    busy.value = true;
    failure.value = "";
    try {
        const answer = (await props.ctx.rpc({
            containerId: props.containerId,
            action: "startDirectMessage"
        })) as { containerId?: string };
        if (answer.containerId) {
            props.ctx.ui.open(answer.containerId);
            emit("close");
        } else {
            failure.value = "Opened on the server; it has not been mirrored here yet.";
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <Popover :open="true" @update:open="(value: boolean) => !value && emit('close')">
        <PopoverAnchor :reference="reference" />
        <PopoverContent
            class="flex w-72 flex-col gap-2 rounded-xl p-3 text-[0.8125rem] shadow-2xl"
            side="bottom"
            align="start"
            :aria-label="title"
            data-slot="chat-person-card"
        >
            <div class="flex items-start gap-2.5">
                <span class="relative shrink-0">
                    <span
                        class="flex size-11 items-center justify-center overflow-hidden rounded-lg text-[0.9rem] font-semibold"
                        :style="{
                            background: faceBackground(avatarUrl, colours.background),
                            color: colours.foreground
                        }"
                    >
                        <span aria-hidden="true">{{ initialsOf(text("name"), text("username")) }}</span>
                        <img
                            v-if="avatarUrl"
                            :src="avatarUrl"
                            :alt="title"
                            class="absolute inset-0 size-full object-cover"
                            @load="pictureLoaded(avatarUrl)"
                        />
                    </span>
                    <StatusDot :status="status" class="absolute -right-[0.15rem] -bottom-[0.15rem]" />
                </span>
                <div class="flex min-w-0 flex-col">
                    <p class="truncate font-semibold">{{ title }}</p>
                    <p class="truncate text-muted-foreground">@{{ text("username") }}</p>
                    <p class="truncate text-muted-foreground">
                        {{ statusLabel }}<span v-if="text('statusText')"> — {{ text("statusText") }}</span>
                    </p>
                </div>
            </div>

            <p v-if="text('email')" class="truncate text-muted-foreground">{{ text("email") }}</p>
            <p v-if="failure" class="text-destructive">{{ failure }}</p>

            <div class="flex items-center gap-1.5">
                <Button
                    v-if="!self"
                    type="button"
                    size="sm"
                    class="h-7 flex-1"
                    :disabled="busy"
                    data-testid="card-start-chat"
                    @click="startChat"
                >
                    {{ busy ? "Opening…" : "Message" }}
                </Button>
                <!-- The way to the whole profile, which is a tab like everything else in this product —
                     and the same glyph mail puts on its own "open in a tab", because it is the same act.
                     A person who has learned it once in a mailbox has learned it here. -->
                <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    class="ml-auto size-7 text-muted-foreground"
                    aria-label="Open this person in a tab"
                    data-tip="Open in a tab"
                    data-testid="card-open"
                    @click="open"
                >
                    <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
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
        </PopoverContent>
    </Popover>
</template>
