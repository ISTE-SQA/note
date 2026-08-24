<script setup lang="ts">
import StatusDot from "./StatusDot.vue";
import { avatarColours, initialsOf } from "../lib/avatar";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";

/**
 * Who that is, beside where you clicked (§7.7).
 *
 * A name in a transcript is a question — *who is this, are they here, can I talk to them* — and the
 * cheapest possible answer is the one that does not take the screen away from the conversation being
 * read. So a card next to the name, and the whole profile only if it is asked for: "Open" puts the
 * person in a tab of their own, where there is room for everything.
 *
 * It is drawn by the conversation rather than by each message so there is exactly one at a time, and
 * positioned in *viewport* coordinates from the rectangle of the thing that was clicked — the card is
 * `fixed`, so it cannot be clipped by the transcript's scroller, which is what a card drawn inside the
 * row would be the moment somebody clicked the top line.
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

const WIDTH = 288;

/**
 * Below the name and aligned to it, unless that runs off the screen — then above, or pulled back
 * along the edge. No floating-ui here: this is one box against two edges, and the arithmetic is
 * shorter than the import.
 */
const place = computed(() => {
    const gap = 8;
    const height = 168;
    const left = Math.min(Math.max(props.anchor.x, gap), Math.max(gap, window.innerWidth - WIDTH - gap));
    const below = props.anchor.y + props.anchor.height + gap;
    const top = below + height > window.innerHeight ? Math.max(gap, props.anchor.y - height - gap) : below;
    return { left: `${left}px`, top: `${top}px`, width: `${WIDTH}px` };
});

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
    // Escape closes, and so does a click anywhere else — the two ways out of every transient thing in
    // this product. Captured, because the click that closes must not also press whatever is under it.
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onOutside, true);
});

onBeforeUnmount(() => {
    window.removeEventListener("keydown", onKey);
    window.removeEventListener("pointerdown", onOutside, true);
});

const root = ref<HTMLElement>();

function onKey(event: KeyboardEvent): void {
    if (event.key === "Escape") {
        emit("close");
    }
}

function onOutside(event: PointerEvent): void {
    // `composedPath`, because this card lives in a shadow root and `event.target` outside it is the
    // host element for everything in here.
    if (!event.composedPath().includes(root.value as EventTarget)) {
        emit("close");
    }
}

function open(): void {
    props.ctx.ui.open(props.containerId);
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
    <div
        ref="root"
        class="fixed z-50 flex flex-col gap-2 rounded-xl border border-border bg-popover p-3 text-[0.8125rem] text-popover-foreground shadow-2xl"
        :style="place"
        role="dialog"
        :aria-label="title"
        data-slot="chat-person-card"
    >
        <div class="flex items-start gap-2.5">
            <span class="relative shrink-0">
                <span
                    class="flex size-11 items-center justify-center overflow-hidden rounded-lg text-[0.9rem] font-semibold"
                    :style="{ background: colours.background, color: colours.foreground }"
                >
                    <span aria-hidden="true">{{ initialsOf(text("name"), text("username")) }}</span>
                    <img
                        v-if="avatarUrl"
                        :src="avatarUrl"
                        :alt="title"
                        class="absolute inset-0 size-full object-cover"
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
            <button
                v-if="!self"
                type="button"
                class="inline-flex h-7 flex-1 cursor-pointer items-center justify-center rounded-md bg-primary px-2 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
                :disabled="busy"
                data-testid="card-start-chat"
                @click="startChat"
            >
                {{ busy ? "Opening…" : "Message" }}
            </button>
            <!-- The way to the whole profile, which is a tab like everything else in this product —
                 and the same glyph mail puts on its own "open in a tab", because it is the same act.
                 A person who has learned it once in a mailbox has learned it here. -->
            <button
                type="button"
                class="ml-auto inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-accent-foreground"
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
            </button>
        </div>
    </div>
</template>
