<script setup lang="ts">
import ModelSelect from "@/components/agent/ModelSelect.vue";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { chatDrop } from "@/components/agent/chat-drop";
import { encodeEmbed } from "@note/editor-model";
import { embedRenderer } from "@/state/plugins";
import { NoteEditor } from "@note/editor-document";
import { ArrowUp, Loader2, Square } from "@lucide/vue";
import { keymap } from "@codemirror/view";
import { Prec } from "@codemirror/state";
import { reserveSpace } from "@/state/reserved";
import { viewScope } from "@/state/view-state";
import { computed, nextTick, ref, useTemplateRef, watch, watchPostEffect } from "vue";

/**
 * What you type to the agent — **the document editor**, not a text field (§8.1).
 *
 * A prompt is markdown like everything else in the product, so it is written with the same editor the
 * answer is rendered by: the live preview, the slash commands, the clipboard fidelity and — the part
 * that matters here — the ability to drop a container into a question. Asking "what does this say?"
 * about something you dragged in is the whole reason §8.1 wanted this.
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
        /** The view this composer belongs to, so what is typed in it outlives the component. */
        stateKey?: string;
    }>(),
    { placeholder: undefined, pending: false, docked: true, stateKey: undefined }
);

const model = defineModel<string | null>("model", { required: true });

const emit = defineEmits<{ send: [text: string]; stop: [] }>();

/**
 * The space the agent's own button must keep out of (ADR 0016) — the same contract a plugin's view
 * gets through `ctx.ui.reserve`, and the shell has to keep it too.
 *
 * **The reservation is the box, not the bar it sits in.** It used to be the bar when docked, on the
 * grounds that the bar is opaque chrome the full width of the pane and a button floating in the corner
 * of it looks like it is *on* the composer. That reasoning held only while the button was never on
 * screen at the same time as this composer. Now it is — over a conversation it means "new chat" — and
 * a full-width reservation leaves it stranded in mid-air above the bar, pointing at nothing, which
 * looks far more broken than a button beside a composer that stops well short of it.
 *
 * What must stay clear is what can be clicked, and that is the box: in a narrow column it spans the
 * pane and the button still climbs above it, which is what keeps Send reachable.
 */
const card = useTemplateRef<HTMLElement>("card");

watchPostEffect((onCleanup) => {
    if (card.value) {
        onCleanup(reserveSpace(card.value));
    }
});

/**
 * The half-written prompt, kept in the **view's** state rather than this component's
 * (`state/view-state.ts`).
 *
 * A composer is rebuilt more often than anybody typing into it would guess — splitting the pane is
 * enough, because the layout tree changes shape and Vue reconstructs the subtree — and a sentence
 * disappearing because a window was rearranged around it is the worst kind of loss: silent, and
 * caused by something unrelated. `stateKey` is the tab; without one (an embed, a test mounting this
 * on its own) it falls back to an ordinary ref and behaves as it always did.
 */
const text = props.stateKey ? viewScope(props.stateKey).ref("draft", "") : ref("");
const box = useTemplateRef<InstanceType<typeof NoteEditor>>("box");

const empty = computed(() => text.value.trim() === "");

/** The shell mounts what a reference in a half-written prompt names. */
const embed = embedRenderer();

function submit(): void {
    const body = text.value.trim();
    if (!body || props.busy || props.pending) {
        return;
    }
    text.value = "";
    emit("send", body);
}

/**
 * Enter sends, Shift+Enter breaks the line.
 *
 * `Prec.highest` because the editor's own keymap binds Enter to "insert a newline and keep the list
 * going", and the default precedence would let that win — the composer would grow a line instead of
 * asking the question. The slash menu is bound higher still and takes Enter while it is open, which
 * is correct: picking a command is what Enter means at that moment.
 */
const sendOnEnter = Prec.highest(
    keymap.of([
        {
            key: "Enter",
            run: () => {
                submit();
                return true;
            }
        },
        { key: "Shift-Enter", run: () => false }
    ])
);

/** A container dropped into a prompt is a **reference**, always (ADR 0012). */
const extensions = [sendOnEnter, chatDrop()];

/** Focused by the panel when the agent is asked for again (double-tap Shift, or the rail button). */
function focus(): void {
    box.value?.focus();
}

/**
 * Puts a reference to a container at the end of the prompt.
 *
 * Called by the view when something is dropped anywhere in the conversation rather than on the box
 * itself — see `ChatView`. A drop on the transcript is still "I want to ask about this", and the only
 * place a question can go is the composer.
 */
function insertReference(containerId: string): void {
    const encoded = `${encodeEmbed({ containerId, mode: "link" })} `;
    text.value = text.value === "" ? encoded : `${text.value.replace(/\s*$/, "")} ${encoded}`;
    void nextTick(focus);
}

defineExpose({ focus, insertReference });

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
            ref="card"
            class="mx-auto w-full max-w-3xl rounded-xl border bg-card shadow-xs transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50"
        >
            <!--
                `dark:bg-transparent` as well as `bg-transparent`. The field's own dark variant is a
                4.5% white wash — invisible against a page, unmissable inside a card — so the box was
                one colour above the fold and another under it, with the seam running across the
                middle of the composer.
            -->
            <NoteEditor
                ref="box"
                v-model="text"
                :placeholder="placeholder ?? 'Ask about your containers…'"
                :embed="embed"
                :extensions="extensions"
                class="note-composer text-sm"
                data-testid="agent-composer"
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
                    :disabled="empty || pending"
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
