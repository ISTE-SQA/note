<script setup lang="ts">
import ModelSelect from "./ModelSelect.vue";
import { Button } from "@note/ui/button";
import { chatDrop } from "../lib/chat-drop.js";
import { encodeEmbed } from "@note/editor-model";
import { platform } from "../lib/context.js";
import type { ViewStateApi } from "@note/plugin-api";
import { NoteEditor, useComposerResize } from "@note/editor-document";
import { ArrowUp, Loader2, Square } from "@lucide/vue";
import { keymap } from "@codemirror/view";
import { Prec } from "@codemirror/state";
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
        /**
         * A turn is running: a stop button appears beside send, and what is sent steers the turn
         * rather than starting another (the `steer` step).
         */
        busy: boolean;
        /**
         * Sending is not possible *yet* — a draft's first message is fetching the container it will
         * live in. Distinct from {@link busy}: there is nothing running, so there is nothing to stop.
         */
        pending?: boolean;
        /**
         * This composer can only send with a server, whatever the outbox would otherwise allow.
         *
         * True on a **draft** — a chat tab with no container behind it yet. Its first message has to
         * create the chat over HTTP and then switch the tab to what came back, so there is an id the
         * caller reads and branches on, and an action whose result is read is not one that may wait
         * (ADR 0042). The same reason `createChannel` and `createDiscussion` are not deferrable.
         */
        requiresServer?: boolean;
        /** How many containers the next turn will be told about. */
        contextCount: number;
        placeholder?: string;
        /**
         * Where a half-typed message is kept, when there is somewhere for it to live.
         *
         * A view's own state, not this component's: splitting a pane rebuilds the instance and the
         * text has to survive it (`ViewStateApi`). A composer with nowhere to put it — an embed, an
         * export — keeps it in a local ref and loses it, which is the right answer there.
         */
        view?: ViewStateApi;
        /**
         * Docked at the bottom of a conversation (the default), or laid out by whoever is centring it
         * on an empty one. Only the frame differs — the divider and the padding of a bottom bar.
         */
        docked?: boolean;
    }>(),
    { placeholder: undefined, pending: false, requiresServer: false, docked: true, view: undefined }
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
        onCleanup(platform().ui.reserve(card.value));
    }
});

/**
 * The box's height, when the person writing wants a different one — the same grip the mail reply and a
 * chat room have, and the same hook behind it (`useComposerResize`).
 *
 * A prompt is markdown, so a question with a list, a quote or a container in it is exactly as likely
 * here as it is in a mail; twelve rems is right for "what does this say?" and much too small for the
 * other kind. The scope is the view, so a chat in two panes has two heights, and it is dropped when
 * the tab is.
 *
 * Only when {@link docked}. Centred on an empty conversation this composer *is* the middle of the
 * pane, with nothing above it to take room from — the same reason mail's `fill` draws no grip.
 */
const resize = useComposerResize(props.view, () => card.value?.querySelector<HTMLElement>(".cm-scroller"));

/**
 * The half-written prompt, kept in the **view's** state rather than this component's (`ViewStateApi`).
 *
 * A composer is rebuilt more often than anybody typing into it would guess — splitting the pane is
 * enough, because the layout tree changes shape and Vue reconstructs the subtree — and a sentence
 * disappearing because a window was rearranged around it is the worst kind of loss: silent, and
 * The scope is the tab's; without one (an embed, a test mounting this on its own) it falls back to an
 * ordinary ref and behaves as it always did.
 */
const text = props.view ? props.view.ref<string>("draft", "") : ref("");
const box = useTemplateRef<InstanceType<typeof NoteEditor>>("box");

const empty = computed(() => text.value.trim() === "");

/** Why the button is what it is, said only when it is not the ordinary case. */
const tip = computed(() => {
    if (refuses.value) {
        return "A new conversation has to be started with a server. This one can wait.";
    }
    return offline.value ? "No server: this is sent when the connection comes back." : undefined;
});

/** No server: what is written still goes, late — unless this box is the one that cannot wait. */
const offline = computed(() => platform().core.reachability.value === "offline");
const refuses = computed(() => offline.value && props.requiresServer);

/** The shell mounts what a reference in a half-written prompt names. */
const embed = platform().ui.embed;

/**
 * What the empty box invites. While a turn runs the box is still open — anything sent is handed to
 * the agent at its next step — and saying so is what makes typing into it a deliberate act rather
 * than a surprise.
 */
const invitation = computed(
    () => props.placeholder ?? (props.busy ? "Tell the agent something while it works…" : "Ask about your containers…")
);

function submit(): void {
    const body = text.value.trim();
    if (!body || props.pending || refuses.value) {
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
//
// **If it is still here to come back to.** Taken unconditionally, this pulled the caret out of
// whatever the person had moved on to: the assistant's edit lands in a document, they click into the
// document to work with it, and a second later the turn ends and their next keystrokes go into the
// chat. Found as the assistant undo test failing one run in five — its second Ctrl-Z undid the
// composer rather than the page — and measured in the page, 2026-09-21. Focus on this conversation (its
// transcript, an approval button, this box) or on nothing at all comes back here; focus anywhere else
// was somebody's choice.
watch(
    () => props.busy,
    (busy, was) => {
        if (was && !busy) {
            void nextTick(() => {
                if (focusIsWithUs()) {
                    focus();
                }
            });
        }
    }
);

/**
 * Whether focus is on this conversation or on nothing, as opposed to somewhere the person put it.
 *
 * Asked of the root this composer is rendered into, because the chat is one plugin instance in its own
 * shadow root (ADR 0004): the element with focus is found by descending through the shadow roots from
 * the document, and this conversation holds it exactly when that root contains it.
 */
function focusIsWithUs(): boolean {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) {
        active = active.shadowRoot.activeElement;
    }
    if (!active || active === document.body || active === document.documentElement) {
        return true;
    }
    const root = card.value?.getRootNode();
    return root !== undefined && root.contains(active);
}
</script>

<template>
    <!--
        The reading column's width, and centred in it. A conversation is read down a narrow column
        (`ChatView` sets the same `max-w-3xl`), and a composer that ran the full width of a maximised
        pane put the send button a hand's travel away from the last word of the answer above it.
    -->
    <div :class="docked ? 'relative shrink-0 bg-background p-2' : ''" :style="docked ? resize.style.value : undefined">
        <!-- The divider between the conversation and the box you write in, made grabbable: the line
             the eye already reads as the edge between the two *is* the grip, which is why the bar
             above draws no `border-t` of its own (`.note-resizer--overlay`, `@note/ui/base.css`). -->
        <div
            v-if="docked"
            class="note-resizer note-resizer--horizontal note-resizer--overlay"
            :data-dragging="resize.dragging.value || undefined"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize the message box"
            data-testid="composer-grip"
            data-tip="Drag to resize · double-click to reset"
            @pointerdown="resize.grab"
            @dblclick="resize.reset"
        ></div>
        <div
            ref="card"
            class="mx-auto w-full max-w-3xl rounded-xl border bg-card shadow-xs transition-[color,box-shadow] focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50"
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
                :placeholder="invitation"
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

                <span
                    v-if="contextCount > 0"
                    class="rounded-md border px-1.5 py-0.5 text-xs text-muted-foreground select-none"
                    data-testid="agent-context"
                    :data-tip="`The agent can see the ${contextCount} container${contextCount === 1 ? '' : 's'} open in this view group.`"
                >
                    {{ contextCount }} open
                </span>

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
                <!--
                    Enabled offline, deliberately, and this replaced a version that greyed it out. The
                    agent cannot answer with no server — but a prompt is worth writing down and doing
                    late, which is the rule the outbox already applies to a mail (ADR 0042). The tip is
                    what makes pressing it an informed act rather than a surprise: the message waits in
                    the transcript, marked, and goes when the connection does.
                -->
                <!-- Beside Stop rather than replaced by it while a turn runs: a message sent then is
                     steering, and hiding the button would say the box does nothing. Only once there is
                     something to send, so the running state's primary control is still Stop. -->
                <Button
                    v-if="!busy || !empty"
                    size="icon-sm"
                    aria-label="Send"
                    :disabled="empty || pending || refuses"
                    :data-tip="tip"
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
