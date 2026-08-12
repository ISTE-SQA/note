<script setup lang="ts">
import ModelSelect from "@/components/agent/ModelSelect.vue";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ArrowUp, Square } from "@lucide/vue";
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
const props = defineProps<{
    busy: boolean;
    /** How many containers the next turn will be told about. */
    contextCount: number;
    placeholder?: string;
}>();

const model = defineModel<string | null>("model", { required: true });

const emit = defineEmits<{ send: [text: string]; stop: [] }>();

const text = ref("");
const box = useTemplateRef<InstanceType<typeof Textarea>>("box");

/** The rows the text needs, up to the point where scrolling is kinder than growing. */
const rows = computed(() => Math.min(8, text.value.split("\n").length));

function submit(): void {
    const body = text.value.trim();
    if (!body || props.busy) {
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
    <div class="border-t bg-background p-2">
        <div
            class="rounded-lg border bg-card transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50"
        >
            <Textarea
                ref="box"
                v-model="text"
                :rows="rows"
                :placeholder="placeholder ?? 'Ask about your containers…'"
                class="max-h-48 min-h-9 resize-none border-0 bg-transparent px-2.5 py-2 text-sm shadow-none focus-visible:ring-0"
                data-testid="agent-composer"
                @keydown="onKeydown"
            />

            <div class="flex items-center gap-1 px-1.5 pb-1.5">
                <ModelSelect v-model="model" />

                <Tooltip v-if="contextCount > 0">
                    <TooltipTrigger as-child>
                        <span class="rounded px-1.5 py-0.5 text-xs text-muted-foreground" data-testid="agent-context">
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
                    variant="secondary"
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
                    :disabled="!text.trim()"
                    data-testid="agent-send"
                    @click="submit"
                >
                    <ArrowUp />
                </Button>
            </div>
        </div>
    </div>
</template>
