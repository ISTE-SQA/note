<script setup lang="ts">
import ApprovalRow from "./ApprovalRow.vue";
import EmbedChip from "./EmbedChip.vue";
import SaidStep from "./SaidStep.vue";
import SteerStep from "./SteerStep.vue";
import ThinkingStep from "./ThinkingStep.vue";
import ToolStep from "./ToolStep.vue";
import { Button } from "@note/ui/button";
import { Textarea } from "@note/ui/textarea";
import type { ApprovalRequest } from "@note/protocol";
import type { ChatTurn } from "../lib/session-tree.js";
import { messageBody } from "../lib/message-documents.js";
import { asFarAsItIsWritten } from "../lib/streaming-markdown.js";
import type { EmbedRenderer } from "@note/editor-document";
import { MarkdownView } from "@note/editor-document/render";
import { platform } from "../lib/context.js";
import { Check, ChevronLeft, ChevronRight, CircleAlert, Clock, Copy, GitBranch, Pencil, RotateCcw } from "@lucide/vue";
import { computed, createApp, nextTick, ref, useTemplateRef } from "vue";
import { copyText } from "@note/ui/lib/clipboard";

/**
 * One turn of the conversation: a prompt, or an answer with everything that went into it.
 *
 * The two roles are deliberately asymmetric. A prompt is a short thing somebody wrote, so it is a
 * bubble against the right edge with its actions on hover. An answer is the content of the panel, so
 * it is full width with no bubble at all — a chrome-free column of rendered markdown, preceded by the
 * rail of what the agent did to produce it.
 *
 * **Versions.** When a turn has siblings — because it was edited or retried — a `< 1/2 >` switcher
 * appears under the prompt. Switching restores that version's *whole* downstream conversation, since
 * the conversation is the path through the tree and its versions are branches of it. Nothing is lost
 * by editing, which is what makes editing worth offering.
 */
const props = withDefaults(
    defineProps<{
        turn: ChatTurn;
        busy: boolean;
        /**
         * The questions this turn has stopped on (ADR 0035). Drawn at the end of the rail, where the
         * call that raised them would have been — see `ApprovalRow`. Empty for every turn but the one
         * that is parked, which the view decides because "which turn is waiting" is a fact about the
         * conversation and not about a message.
         */
        approvals?: ApprovalRequest[];
        /**
         * Written with no server, and still waiting for one (ADR 0042's rule, applied to a prompt).
         *
         * Said on the message rather than anywhere else, because that is what the person is uncertain
         * about: not whether the machine is online — the rail's dot says that — but whether *this
         * sentence* went. A banner over the conversation would answer the question they did not ask.
         */
        unsent?: boolean;
    }>(),
    { approvals: () => [], unsent: false }
);

const emit = defineEmits<{
    edit: [nodeId: string, text: string];
    retry: [nodeId: string];
    fork: [nodeId: string];
    switchVersion: [nodeId: string, version: number];
    finalize: [];
}>();

const node = computed(() => props.turn.node);
const isUser = computed(() => node.value.role === "user");

/**
 * What this message says — **the document it was written into**, where there is one (ADR 0009).
 *
 * The two start identical and come apart the moment anything happens to the page: a markdown table
 * imported into a real table container, most of all, which is the difference between a reply that
 * shows a grid and one that shows a wall of pipes. Falls back to the message's own text while the
 * page is being read, and for a turn that is still streaming and has no page yet.
 */
/*
 * `||` and not `??`: an **empty** page is not a reason to draw an empty bubble. A document read the
 * instant after it was written can answer with nothing — a copy that has not caught up with it yet, a
 * subscription answered before its text — and the cache keeps whatever it was told and never asks
 * again. The message's own text is the same words, so falling back to it is never wrong.
 */
const body = computed(() => messageBody(node.value.containerId) || node.value.content);

/**
 * Both halves of a turn are markdown now: a prompt is written in the same editor (§8.1).
 *
 * While the answer is arriving it is cut back to what is finished — see `asFarAsItIsWritten`. The
 * only thing that costs is that a reference appears a token after the id does, and what it buys is
 * that it never appears as the whole container first.
 */
const answer = computed(() => (props.turn.streaming ? asFarAsItIsWritten(body.value) : body.value));

/**
 * The timeline rows.
 *
 * Every step the node has. This used to filter `settled` out (ADR 0035 withdraws ADR 0074), because
 * the kind stayed in the protocol union so that chats written while it existed still parsed and an
 * old row would otherwise have fallen through to the tool branch below and been drawn as a call that
 * never happened. The kind is gone from the union as of 2026-09-05 and `chatStepsSchema` drops a row
 * it does not recognise, so there is nothing left here to filter: an old `settled` row never reaches
 * this component.
 */
const thinkingSteps = computed(() => node.value.steps);

/**
 * The trailing row for a round that is under way and has produced nothing yet.
 *
 * It is a **thinking** row, not a "Working…" one. What a person watches for the first half-minute of
 * a real turn is the model's time to its first token — the system prompt is long and the skills are
 * read into it — and a row that said "Working…" and was then replaced by a finished "Thought · 20.6s"
 * described none of that: the thinking appeared to arrive only once it was over. Now the row is there
 * from the first second, says "Thinking", spins, and fills in with the reasoning as it streams.
 *
 * It is only shown when nothing else on the rail is already saying so — a thinking block that is
 * streaming, a call that is running, a question waiting for an answer, or the answer itself arriving.
 */
const tail = computed(() => thinkingSteps.value.at(-1));

const waiting = computed(() => {
    if (!props.turn.streaming || props.approvals.length > 0 || answer.value) {
        return false;
    }
    const last = tail.value;
    if (last?.kind === "tool") {
        return last.state === "done" || last.state === "error";
    }
    // A thinking row with no duration on it is the one being written; anything else is finished.
    return !(last?.kind === "thinking" && last.seconds === undefined);
});

/** Whether a step is the bottom of the rail — the busy row and the questions come after it. */
const lastRow = computed(() => !waiting.value && props.approvals.length === 0);

// --- editing a prompt ---------------------------------------------------------------------------

const editing = ref(false);
const draft = ref("");
const editor = useTemplateRef<InstanceType<typeof Textarea>>("editor");

function startEdit(): void {
    draft.value = node.value.content;
    editing.value = true;
    void nextTick(() => {
        const element = editor.value?.$el as HTMLTextAreaElement | undefined;
        element?.focus();
        element?.setSelectionRange(element.value.length, element.value.length);
    });
}

function saveEdit(): void {
    const text = draft.value.trim();
    if (!text) {
        return;
    }
    editing.value = false;
    emit("edit", node.value.id, text);
}

function onEditKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
        event.preventDefault();
        editing.value = false;
    } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        saveEdit();
    }
}

// --- copying ---------------------------------------------------------------------------------------

const copied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | undefined;

async function copy(): Promise<void> {
    // Refused, and nothing to recover: the text is on screen and selectable.
    if (!(await copyText(node.value.content))) {
        return;
    }
    copied.value = true;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => (copied.value = false), 1500);
}

// --- versions ---------------------------------------------------------------------------------------

const versionCount = computed(() => props.turn.versions.length);

function step(delta: number): void {
    const next = props.turn.version + delta;
    if (next >= 0 && next < versionCount.value) {
        emit("switchVersion", node.value.id, next);
    }
}

/**
 * How a message's embeds are mounted, and there are two kinds.
 *
 * A **reference** — what the agent writes when it names a container — becomes a chip that opens the
 * real thing, because a pointer you cannot follow is a footnote. A small application per chip,
 * mounted imperatively, because that is the contract the markdown renderer offers: it hands out an
 * element and expects a disposer back.
 *
 * An **embed** is the container itself, drawn by the shell. A message is a document (ADR 0009) and a
 * document holds containers: the table a model wrote as pipe syntax is a `table` container by the time
 * this renders, and it should look like one.
 */
const shellEmbed = platform().ui.embed;

const embed: EmbedRenderer = async (containerId, element, options) => {
    if (options?.mode !== "reference") {
        // A real embed, mounted by the shell: this is how a table imported out of the model's pipe
        // syntax appears in the conversation as the container it became (ADR 0009). It is the same
        // mounting an embedded container gets anywhere else, `readonly` included — a transcript is a
        // reading surface, and what is quoted in it is being read too.
        return shellEmbed(containerId, element, { ...options, readonly: true });
    }
    // A **reference** is a chip. The agent is told to write `!embed[id]{mode=link}` when it names a
    // container, and a border around a chip is a second border around the one the chip already draws.
    // Said the way the host listens for it (`data-note-embed-chrome`, read back after this resolves).
    element.dataset.noteEmbedChrome = "none";
    const app = createApp(EmbedChip, { containerId });
    app.mount(element);
    return () => app.unmount();
};
</script>

<template>
    <!-- A prompt ------------------------------------------------------------------------------- -->
    <div v-if="isUser" class="group flex flex-col items-end gap-1" data-testid="chat-message" data-role="user">
        <div v-if="editing" class="w-full rounded-lg border bg-card p-2">
            <Textarea
                ref="editor"
                v-model="draft"
                rows="3"
                class="min-h-16 resize-y border-0 bg-transparent p-1 shadow-none focus-visible:ring-0"
                @keydown="onEditKeydown"
            />
            <div class="mt-1 flex justify-end gap-1.5">
                <Button variant="ghost" size="sm" @click="editing = false">Cancel</Button>
                <Button size="sm" :disabled="!draft.trim() || busy" @click="saveEdit">Ask again</Button>
            </div>
        </div>

        <template v-else>
            <!--
                Rendered, not printed. A prompt is written in the document editor (§8.1), so it is
                markdown like everything else — and a container dropped into a question arrives as a
                reference, which has to come out the other end as the chip naming it rather than as
                `!embed[019ff…]{mode=link}` in the middle of somebody's sentence.
            -->
            <div class="max-w-[85%] rounded-2xl rounded-br-sm bg-secondary px-3 py-2 text-sm text-secondary-foreground">
                <MarkdownView :source="body" :embed="embed" />
            </div>

            <!--
                Not an error, and drawn as one would be wrong: nothing has failed, and the one thing
                asked of the reader is patience. Always visible rather than on hover, unlike the row of
                actions below it — this is the state of the message, not something to do to it.
            -->
            <div
                v-if="unsent"
                class="flex items-center gap-1 text-xs text-muted-foreground"
                data-testid="chat-message-unsent"
            >
                <Clock class="size-3" />
                Waiting for a connection
            </div>

            <div class="flex h-6 items-center gap-0.5 text-muted-foreground">
                <div
                    class="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
                >
                    <Button
                        :data-tip="copied ? 'Copied' : 'Copy'"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Copy"
                        @click="copy"
                    >
                        <Check v-if="copied" class="text-brand" />
                        <Copy v-else />
                    </Button>
                    <Button
                        data-tip="Edit — asks again as a new version"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Edit"
                        :disabled="busy"
                        data-testid="chat-edit"
                        @click="startEdit"
                    >
                        <Pencil />
                    </Button>
                    <Button
                        data-tip="Ask again"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Ask again"
                        :disabled="busy"
                        data-testid="chat-retry"
                        @click="emit('retry', node.id)"
                    >
                        <RotateCcw />
                    </Button>
                </div>

                <!-- The version switcher stays put rather than appearing on hover: it is state, not
                     an action, and a turn with three versions should say so without being touched. -->
                <div v-if="versionCount > 1" class="flex items-center gap-0.5 text-xs" data-testid="chat-versions">
                    <!-- The same `ghost`/`icon-xs` pair as the actions in the row above, which these
                         two spelled out by hand and got wrong in the one way a class list always does:
                         a bare `<button>` has no focus ring, so the stepper could be tabbed to and gave
                         no sign of it. -->
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Previous version"
                        :disabled="turn.version === 0"
                        @click="step(-1)"
                    >
                        <ChevronLeft class="size-3.5" />
                    </Button>
                    <span class="tabular-nums">{{ turn.version + 1 }}/{{ versionCount }}</span>
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Next version"
                        :disabled="turn.version === versionCount - 1"
                        @click="step(1)"
                    >
                        <ChevronRight class="size-3.5" />
                    </Button>
                </div>
            </div>
        </template>
    </div>

    <!-- An answer ----------------------------------------------------------------------------- -->
    <div v-else class="group min-w-0 space-y-1" data-testid="chat-message" data-role="agent">
        <div v-if="thinkingSteps.length || waiting || approvals.length">
            <template v-for="(entry, index) in thinkingSteps" :key="index">
                <ThinkingStep
                    v-if="entry.kind === 'thinking'"
                    :step="entry"
                    :streaming="turn.streaming && index === thinkingSteps.length - 1 && !answer"
                    :first="index === 0"
                    :last="lastRow && index === thinkingSteps.length - 1"
                />
                <SaidStep
                    v-else-if="entry.kind === 'said'"
                    :step="entry"
                    :embed="embed"
                    :first="index === 0"
                    :last="lastRow && index === thinkingSteps.length - 1"
                />
                <SteerStep
                    v-else-if="entry.kind === 'steer'"
                    :step="entry"
                    :first="index === 0"
                    :last="lastRow && index === thinkingSteps.length - 1"
                />
                <ToolStep
                    v-else
                    :step="entry"
                    :first="index === 0"
                    :last="lastRow && index === thinkingSteps.length - 1"
                />
            </template>
            <!-- The round that has not said anything yet, drawn as the row it is about to become. -->
            <ThinkingStep
                v-if="waiting"
                :step="{ kind: 'thinking', text: '' }"
                :streaming="true"
                :first="thinkingSteps.length === 0"
                :last="approvals.length === 0"
            />
            <!-- The question, on the rail rather than over the whole application (ADR 0035). -->
            <ApprovalRow v-for="request in approvals" :key="request.id" :request="request" />
        </div>

        <!-- Wrapped rather than classed directly: `MarkdownView` renders through an inner component,
             so attributes put on it do not reliably reach the element they are meant for. -->
        <div v-if="answer" class="text-sm" data-testid="chat-answer">
            <MarkdownView :source="answer" :embed="embed" />
        </div>

        <p v-if="node.status === 'error'" class="flex items-center gap-1.5 text-xs text-destructive">
            <CircleAlert class="size-3.5 shrink-0" />
            {{ node.error || "The agent could not finish this turn." }}
        </p>
        <p v-else-if="node.status === 'aborted'" class="select-none text-xs text-muted-foreground italic">Stopped.</p>
        <!-- Parked on a question this window has not got hold of yet (ADR 0009): the request is
             fetched over its own route and pushed over the socket, and neither has necessarily
             arrived by the time the node says it is waiting. With the question on screen the row
             above says all of this, so the sentence would be saying it twice. -->
        <p
            v-else-if="node.status === 'awaiting' && approvals.length === 0"
            class="text-xs text-muted-foreground italic"
        >
            Waiting for you to answer.
        </p>

        <!--
            While it runs: make it answer from what it already has. That one belongs here, beside the
            turn it is about, because "answer now" is a thing you decide while reading what the agent
            has found so far.

            **Stopping does not** (2026-08-20). The composer's send button is the stop button while a
            turn runs (`agent-stop`), and a second Stop under the answer was the same action offered
            twice, a few centimetres apart, one of them looking like the primary control of the turn.
            There is one place to stop, and it is where the eye already goes to type the next thing.

            **Not while it is parked** (2026-08-29). A turn waiting on a question is not going to
            answer now or at any other time until somebody answers the question, so the button did
            nothing at all in the one state where it was directly under a row asking for a decision —
            beside two buttons that *do* answer it, which is the worst place for a third that looks
            like a third option and is not one.
        -->
        <div v-if="turn.streaming && node.status !== 'awaiting'" class="flex items-center gap-1.5 pt-1">
            <Button variant="ghost" size="xs" data-testid="chat-finalize" @click="emit('finalize')">
                Answer now
            </Button>
        </div>

        <div
            v-else-if="answer || node.status !== 'done'"
            class="flex items-center gap-0.5 text-muted-foreground opacity-60 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
        >
            <Button
                :data-tip="copied ? 'Copied' : 'Copy'"
                variant="ghost"
                size="icon-xs"
                aria-label="Copy"
                @click="copy"
            >
                <Check v-if="copied" class="text-brand" />
                <Copy v-else />
            </Button>
            <Button
                data-tip="Ask again"
                variant="ghost"
                size="icon-xs"
                aria-label="Ask again"
                :disabled="busy"
                @click="emit('retry', node.id)"
            >
                <RotateCcw />
            </Button>
            <Button
                data-tip="New chat from here"
                variant="ghost"
                size="icon-xs"
                aria-label="New chat from here"
                :disabled="busy"
                data-testid="chat-fork"
                @click="emit('fork', node.id)"
            >
                <GitBranch />
            </Button>
        </div>
    </div>
</template>
