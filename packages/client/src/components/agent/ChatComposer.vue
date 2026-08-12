<script setup lang="ts">
import ModelSelect from "@/components/agent/ModelSelect.vue";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ArrowUp, Loader2, Square } from "@lucide/vue";
import { computed, nextTick, ref, useTemplateRef, watch } from "vue";

/**
 * What you type to the agent.
 *
 * Enter sends and Shift+Enter breaks the line, which is the convention every chat has trained people
 * into; the box grows with the text up to a point and then scrolls, so a long prompt does not eat the
 * conversation above it.
 *
 * The controls beneath it are the frame of the *next* turn — which model, and what the agent is being
 * shown — rather than actions. §8.1 gives the chat the view group it belongs to; naming that here is
 * what makes "summarise this" unambiguous, and what stops it from being a surprise.
 */
const props = withDefaults(
    defineProps<{
        /** A turn is running: the send button becomes the stop button. */
        busy: boolean;
        /**
         * Sending is not possible *yet* — a draft's first message is fetching the container it will
         * live in. Distinct from {@link busy}: there is nothing running, so there is nothing to stop.
         */
        pending?: boolean;
        /** How many containers the next turn will be told about. */
        contextCount: number;
        placeholder?: string;
        /**
         * Docked at the bottom of a conversation (the default), or laid out by whoever is centring it
         * on an empty one. Only the frame differs — the divider and the padding of a bottom bar.
         */
        docked?: boolean;
    }>(),
    { placeholder: undefined, pending: false, docked: true }
);

const model = defineModel<string | null>("model", { required: true });

const emit = defineEmits<{ send: [text: string]; stop: [] }>();

const text = ref("");
const box = useTemplateRef<InstanceType<typeof Textarea>>("box");

/** The rows the text needs, up to the point where scrolling is kinder than growing. */
const rows = computed(() => Math.min(8, text.value.split("\n").length));

function submit(): void {
    const body = text.value.trim();
    if (!body || props.busy || props.pending) {
        return;
    }
    text.value = "";
    emit("send", body);
}

function onKeydown(event: KeyboardEvent): void {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        submit();
    }
}

/** Focused by the panel when the agent is asked for again (double-tap Shift, or the rail button). */
function focus(): void {
    const element = box.value?.$el as HTMLTextAreaElement | undefined;
    element?.focus();
}

defineExpose({ focus });

// The moment a turn ends, the cursor belongs back in the box: the overwhelmingly likely next action
// is a follow-up, and having to click into the composer after every answer is a papercut per turn.
watch(
    () => props.busy,
    (busy, was) => {
        if (was && !busy) {
            void nextTick(focus);
        }
    }
);
</script>

<template>
    <!--
        The reading column's width, and centred in it. A conversation is read down a narrow column
        (`ChatView` sets the same `max-w-3xl`), and a composer that ran the full width of a maximised
        pane put the send button a hand's travel away from the last word of the answer above it.
    -->
    <div :class="docked ? 'shrink-0 border-t bg-background p-2' : ''">
        <div
            class="mx-auto w-full max-w-3xl rounded-xl border bg-card shadow-xs transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50"
        >
            <!--
                `dark:bg-transparent` as well as `bg-transparent`. The field's own dark variant is a
                4.5% white wash — invisible against a page, unmissable inside a card — so the box was
                one colour above the fold and another under it, with the seam running across the
                middle of the composer.
            -->
            <Textarea
                ref="box"
                v-model="text"
                :rows="rows"
                :placeholder="placeholder ?? 'Ask about your containers…'"
                class="max-h-48 min-h-9 resize-none border-0 bg-transparent px-3 py-2.5 text-sm shadow-none focus-visible:ring-0 dark:bg-transparent"
                data-testid="agent-composer"
                @keydown="onKeydown"
            />

            <!--
                The frame of the *next* turn — which model, and what the agent is being shown — laid
                out as a row of small controls inside the box rather than as a bar across the pane.
                The gap on the left is where attachments will go.
            -->
            <div class="flex items-center gap-1.5 px-2 pb-2">
                <ModelSelect v-model="model" />

                <Tooltip v-if="contextCount > 0">
                    <TooltipTrigger as-child>
                        <span
                            class="rounded-md border px-1.5 py-0.5 text-xs text-muted-foreground"
                            data-testid="agent-context"
                        >
                            {{ contextCount }} open
                        </span>
                    </TooltipTrigger>
                    <TooltipContent>
                        The agent can see the {{ contextCount }} container{{ contextCount === 1 ? "" : "s" }} open in
                        this view group.
                    </TooltipContent>
                </Tooltip>

                <div class="flex-1" />

                <Button
                    v-if="busy"
                    size="icon-sm"
                    variant="outline"
                    aria-label="Stop"
                    data-testid="agent-stop"
                    @click="emit('stop')"
                >
                    <Square />
                </Button>
                <Button
                    v-else
                    size="icon-sm"
                    aria-label="Send"
                    :disabled="!text.trim() || pending"
                    data-testid="agent-send"
                    @click="submit"
                >
                    <Loader2 v-if="pending" class="animate-spin" />
                    <ArrowUp v-else />
                </Button>
            </div>
        </div>
    </div>
</template>
