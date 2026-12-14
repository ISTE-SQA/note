<script setup lang="ts">
import MailActions from "../components/MailActions.vue";
import { ScrollArea } from "@note/ui/scroll-area";
import { revealIn } from "@note/ui/lib/reveal";
import { useDropHighlight } from "@note/ui/lib/drop-highlight";
import MailDraft from "../components/MailDraft.vue";
import MailDraftRow from "../components/MailDraftRow.vue";
import { containerFromDrag, isContainerDrag } from "@note/editor-document";
import MailEntry from "../components/MailEntry.vue";
import { messageEntries, readMessage, type MessageInfo } from "../lib/config";
import { previewOf } from "../lib/preview";
import { justStarted } from "../lib/draft";
import { markRead } from "../lib/read";
import { registerThread, takeRevealed, type RevealOptions } from "../lib/navigators";
import { everyChild, traceOpen } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, nextTick, onMounted, ref, shallowRef, useTemplateRef } from "vue";

/**
 * A conversation: its messages in the order they happened, and a composer under them.
 *
 * **A conversation of one is drawn as a mail** (ADR 0027). Every mirrored message is inside a thread
 * now, including the receipt nobody will ever answer, so this is the view for most mail as well as
 * for a long exchange. The difference is one line of template: with a single message there is nothing
 * to collapse it *to*, so it is not collapsible and its header stops being a control. What is left is
 * what `MailMessage.vue` draws, which was always the intention — one mail and a conversation are the
 * same thing on screen, differing only in how many of them there are.
 *
 * The last message is what the view opens expanded, because a thread is read from the bottom. What is
 * *answered* is whichever message the reader opened: the three buttons are under every one of them
 * (`MailEntry`'s slot), and each press starts another draft in the stack at the foot of the pane.
 */
const props = defineProps<{ ctx: ContainerContext }>();

interface Entry {
    container: Container;
    info: MessageInfo;
    open: boolean;
}

const entries = shallowRef<Entry[]>([]);
/**
 * The unsent replies in this conversation, in the order they were started.
 *
 * Children like the messages are, so they arrive with the same listing and are gone the moment one is
 * sent or discarded. More than one is allowed on purpose: a forward and a reply are two different
 * unsent mails about the same conversation, and refusing the second would be this view deciding what
 * somebody is allowed to be in the middle of.
 *
 * All of them are drawn. One is the composer ({@link edited}) and the rest are rows with an Edit
 * button, which is the only part of this that is a layout decision rather than a fact about the
 * containers: every one of them is a whole mail with its own recipients, its own document and its own
 * Send button, and opening a row is switching boxes rather than loading anything.
 */
const drafts = shallowRef<Container[]>([]);
/**
 * Which draft is the composer. The others are rows with an Edit button (`MailDraftRow`).
 *
 * In the view rather than in this component, for the reason {@link opened} is: splitting a pane
 * rebuilds the instance, and a conversation that silently moved the caret to a different unsent mail
 * because a window was rearranged would be one nobody could write in.
 *
 * The **last** one when this names nothing — a draft that has been thrown away, or a conversation
 * opened fresh. That is the one most recently started, which is what pressing Reply just made and what
 * a mail client puts at the bottom of the thread.
 */
const editing = props.ctx.view.ref<string>("editing", "");
/**
 * The opening words of each draft, for the rows that are not the composer.
 *
 * Read for all of them at once (`contents`) rather than by mounting something over each document: a
 * row is a line of text, and a composer is a live CRDT handle and a subscription. Re-read whenever the
 * open one changes, so the draft that has just been collapsed shows what was typed into it and not
 * what it held when the conversation was drawn.
 */
const previews = shallowRef(new Map<string, string>());
const loading = ref(true);
const failure = ref("");

/**
 * Which messages the reader has opened, kept in the view rather than here (`ctx.view`).
 *
 * The instance is rebuilt whenever the layout tree changes shape around it — splitting a pane is
 * enough — and a conversation that collapses itself back to its last message because a window was
 * rearranged has thrown away the reading somebody was doing.
 */
const opened = props.ctx.view.ref<string[]>("opened", []);

/** The draft the composer is over: the one chosen, or the newest. */
const edited = computed(
    () => drafts.value.find((draft) => draft.id === editing.value) ?? drafts.value.at(-1) ?? undefined
);

/** Opening one of the rows: it becomes the composer, and whatever was open becomes a row. */
function edit(draft: Container): void {
    editing.value = draft.id;
    void readPreviews();
}

async function readPreviews(): Promise<void> {
    const ids = drafts.value.map((draft) => draft.id);
    if (ids.length === 0) {
        previews.value = new Map();
        return;
    }
    const texts = await props.ctx.containers.contents(ids).catch(() => new Map<string, string>());
    const next = new Map<string, string>();
    for (const [id, markdown] of texts) {
        next.set(id, previewOf(markdown, 120));
    }
    previews.value = next;
}

const paneEl = ref<HTMLElement>();
/** Outlined while a drop would go into the reply, as every surface that takes one is (2026-11-27). */
const threadDrop = useDropHighlight(paneEl);

/**
 * What actually scrolls, which is not the element this component writes: the conversation is a
 * `ScrollArea` (CLAUDE.md §3) and reka puts the scrolling box one level in. A `computed` because the
 * viewport does not exist until this has mounted.
 */
const scrollEl = computed(
    () => paneEl.value?.querySelector<HTMLElement>(".mail-scroll > [data-slot=scroll-area-viewport]") ?? undefined
);

/**
 * Showing one message of this conversation, because somebody searched for it (ADR 0028).
 *
 * A thread opens with its last message expanded and the rest as one line each, which is how a
 * conversation is read and exactly wrong for a hit in the third mail of eight: the words somebody
 * searched for are behind a collapsed row, and the reader is told the search found something and then
 * shown a conversation with no sign of it.
 *
 * `false` when this conversation does not hold that message — the caller then falls back to opening
 * it on its own, and to leaving the request for a conversation that has not been drawn yet.
 */
function show(messageId: string, options: RevealOptions = {}): boolean {
    const entry = entries.value.find((candidate) => candidate.container.id === messageId);
    if (!entry) {
        return false;
    }
    if (options.only) {
        // A row of a folder was clicked, and the row is this mail: the rest of the exchange is one
        // line each, however recent or unread — clicking the mail you sent in March is not asking for
        // the reply that arrived yesterday.
        for (const candidate of entries.value) {
            candidate.open = candidate === entry;
        }
        opened.value = [messageId];
        entries.value = [...entries.value];
    } else if (!entry.open) {
        entry.open = true;
        opened.value = [...opened.value, messageId];
        entries.value = [...entries.value];
    }
    void scrollToMessage(messageId);
    return true;
}

/**
 * Centres a message in the conversation, and keeps it centred while the thread finishes drawing.
 *
 * By hand rather than `scrollIntoView`, which walks every scroller it can reach — through the shadow
 * root, through the folder's list beside this and out into the shell's own panes, so bringing a mail
 * into view moves the page under the tab strip. Only the viewport this component owns is touched:
 * that arithmetic is `centreIn`, and `revealIn` is it repeated for as long as the target keeps
 * moving. A thread is full of things that arrive after the layout does — remote pictures, quoted
 * mail expanding, a signature's logo — and every one of them above the target pushed it down after
 * the single scroll this used to do.
 */
async function scrollToMessage(messageId: string): Promise<void> {
    await nextTick();
    const viewport = scrollEl.value;
    if (!viewport) {
        return;
    }
    await revealIn(viewport, () => viewport.querySelector<HTMLElement>(`[data-container="${messageId}"]`));
}

/**
 * `quiet` for a reload nobody asked for — the mirror storing a reply, or this conversation being
 * marked read a moment after it was opened. Putting "Loading…" up in place of a mail somebody has
 * just clicked on is the whole of what "it reloads when I open it" looked like.
 */
async function load(options: { quiet?: boolean } = {}): Promise<void> {
    if (!options.quiet) {
        loading.value = true;
    }
    failure.value = "";
    try {
        // One read, answered by this machine's copy where it holds the conversation (ADR 0135): a
        // conversation already read opens at the speed of the disk rather than of the network.
        const children = await everyChild(props.ctx.containers, props.ctx.containerId);
        if (!options.quiet) {
            traceOpen("mail: conversation read", children.length);
        }
        const rows = messageEntries(children);
        drafts.value = children.filter((container) => container.type === "mail-draft");
        void readPreviews();
        /** Where the reader starts, on a conversation opened fresh. */
        let start: string | undefined;
        if (opened.value.length > 0) {
            // Reading already under way: put back exactly what was open.
            for (const row of rows) {
                row.open = opened.value.includes(row.container.id);
            }
        } else {
            // What has not been read yet, and the last message — the rest collapsed. A thread is read
            // from the bottom, and one that opens with fifteen expanded mails is one you have to scroll
            // to the end of before reading; but the three that arrived since you last looked are the
            // point of opening it, which is what every client that groups by conversation shows.
            const lastRow = rows.at(-1);
            for (const row of rows) {
                row.open = !row.info.seen || row === lastRow;
            }
            opened.value = rows.filter((row) => row.open).map((row) => row.container.id);
            start = (rows.find((row) => !row.info.seen) ?? lastRow)?.container.id;
        }
        entries.value = rows;
        if (!options.quiet) {
            void nextTick(() => traceOpen("mail: conversation drawn", rows.length, "shown"));
        }

        // Asked for while this conversation was still mounting: a search hit under the account, three
        // mounts ago. See `lib/navigators.ts`.
        const wanted = takeRevealed(props.ctx.containerId);
        if (wanted) {
            show(wanted.messageId, { only: wanted.only });
        } else if (start && !options.quiet && rows.length > 1) {
            /*
             * Opened from the list: taken to the mail worth reading. It never scrolled — the newest mail
             * was expanded at the foot of a column of collapsed rows, below the fold on any conversation
             * longer than a few messages, and the pane showed the oldest lines of the exchange.
             */
            void scrollToMessage(start);
        }

        /**
         * Opening a conversation reads **all** of it (`read.ts`) — not only the message the view
         * happens to have expanded.
         *
         * That is what a conversation is: the folder lists one row for it, the row is bold when
         * anything in it is unread, and a reader who opens it and finds it still bold has been told
         * nothing they can act on. It is also what every mail client that groups by conversation does,
         * and the reason this is one call on the thread rather than one per message: a thread of
         * fifteen is a single `STORE` upstream.
         */
        const unseen = rows.filter((row) => !row.info.seen).map((row) => row.container.id);
        if (unseen.length > 0) {
            // The messages too: a folder lists them one row each, through links (`readHere`).
            markRead(props.ctx, props.ctx.containerId, { covers: unseen });
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

/**
 * Reply, Reply all or Forward was pressed on one of the messages, and the draft it made is the one to
 * write in: it is what the person just asked for, and `fresh` then puts the caret in it.
 *
 * Named here rather than left to the default — the newest draft — because the two are only the same
 * while nothing has been reordered, and a button that put the caret in somebody else's half-written
 * forward would be worse than one that did nothing.
 */
function started(draft: Container): void {
    editing.value = draft.id;
    void load({ quiet: true });
}

/**
 * The reply was thrown away. The conversation stays, because it is the mail (ADR 0027).
 *
 * This used to have to follow a thread that un-made itself when the reply that created it went. It
 * is now a redraw: one fewer composer at the foot of the pane, and the messages above it untouched.
 */
function discarded(): void {
    void load({ quiet: true });
}

function toggle(entry: Entry): void {
    entry.open = !entry.open;
    opened.value = entry.open
        ? [...opened.value, entry.container.id]
        : opened.value.filter((id) => id !== entry.container.id);
    entries.value = [...entries.value];
}

/** One message, redrawn in place from its container — see the change listener below. */
async function redrawEntry(containerId: string): Promise<void> {
    try {
        const container = await props.ctx.containers.get(containerId);
        entries.value = entries.value.map((entry) =>
            entry.container.id === containerId ? { ...entry, container, info: readMessage(container) } : entry
        );
    } catch {
        void load({ quiet: true });
    }
}

onMounted(() => {
    void load();
    // Reachable by the container it is drawing rather than by its context: in a folder's reading pane
    // this is mounted by `ui.embed` and has a context of its own that nothing outside it holds.
    props.ctx.onDispose(registerThread(props.ctx.containerId, { show }));
    /**
     * Reloading when something under this conversation changes.
     *
     * Coalesced, because the changes arrive in bursts: marking a thread read writes one revision per
     * message, and a mirror pass storing a reply writes the message and then its attachments. Each of
     * those is a change on this thread, and reloading once per revision is a conversation that spends
     * the second re-reading itself rather than drawing.
     */
    let pending: ReturnType<typeof setTimeout> | undefined;
    const stop = props.ctx.containers.onChanged((event) => {
        if (event.parentId !== props.ctx.containerId) {
            return;
        }
        /*
         * Text, not structure (ADR 0135). A draft's words are drawn here only as its preview; a mail's
         * are followed live by its own document (`MailBody`). Neither is a reason to list the
         * conversation again.
         */
        if (event.change === "content") {
            if (drafts.value.some((draft) => draft.id === event.containerId)) {
                void readPreviews();
            }
            return;
        }
        // A mail already on screen, changed — marked seen, as opening this conversation does to it.
        // The platform pushed its new row before saying so, so it is redrawn from what this tab holds
        // rather than by listing the conversation again: the same answer, less the request.
        if (event.change === "updated" && entries.value.some((entry) => entry.container.id === event.containerId)) {
            void redrawEntry(event.containerId);
            return;
        }
        clearTimeout(pending);
        pending = setTimeout(() => void load({ quiet: true }), 200);
    });
    props.ctx.onDispose(() => {
        clearTimeout(pending);
        stop();
    });
});

/**
 * The composer, as an array of one: `ref` inside a `v-for` is a list however few of its branches
 * mount, and exactly one draft is ever drawn as a box (the rest are rows).
 */
interface DraftBox {
    accept(containerId: string, mode: "embed" | "link"): Promise<void>;
}
const replies = useTemplateRef<DraftBox[]>("replies");

/**
 * Dropping a container **on the conversation** while a reply is open.
 *
 * The mail being written is a box at the bottom of a scroller full of mail nobody is editing, so the
 * likeliest place for a drag to end is over a message — where it means "put this in what I am
 * writing" and used to mean nothing at all. Only while there *is* a reply: a thread with no draft in
 * it has nothing for a container to go into, and a frame promising otherwise would be a lie the drop
 * then fails to keep. `MailActions` is how a reply is started, and that has not changed.
 */
function overDrop(event: DragEvent): void {
    // The reply's own box is inside this element and takes the drop at the point it lands; this is
    // for the rest of the thread, and standing back for it keeps one drop one embed.
    threadDrop.over(event, isContainerDrag(event) && drafts.value.length > 0);
    if (event.defaultPrevented || !isContainerDrag(event) || drafts.value.length === 0) {
        return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = event.shiftKey ? "link" : "copy";
    }
}

async function onDrop(event: DragEvent): Promise<void> {
    const dropped = containerFromDrag(event);
    if (event.defaultPrevented || !dropped || drafts.value.length === 0) {
        return;
    }
    event.preventDefault();
    // To the box that is open, which is the reply being written — the rows beside it are drafts
    // nobody has the caret in, and dropping a diagram on a conversation cannot sensibly mean "into
    // that one".
    // Handed to the box drawing the reply rather than written into the draft's document from here.
    // Both end in the same CRDT, and only one of them shows up: the composer holds the handle its
    // editor is mounted on, and a second handle opened on the same container is a different object
    // whose writes reach the pane a server round trip later, if at all. The embed landed in the
    // stored draft and the box on screen stayed empty — the one place the reader was looking.
    await replies.value?.[0]?.accept(dropped.containerId, dropped.mode);
}
</script>

<template>
    <div
        ref="paneEl"
        class="mail-thread relative"
        :data-note-dropping="threadDrop.dropping.value || undefined"
        :data-mode="ctx.mode"
        data-slot="mail-thread"
        @dragover="overDrop"
        @drop="onDrop"
    >
        <!--
            Only when this thread *is* the page. Embedded — in the folder's reading pane, or in
            somebody's document — the header around it already names the conversation, and a heading
            underneath repeating it is the same words twice.
        -->
        <!-- The conversation scrolls; the box you answer it in does not. -->
        <ScrollArea class="mail-scroll min-h-0 flex-auto">
            <div class="mail-scroll-body flex flex-col gap-3">
                <h1 v-if="ctx.mode === 'full'" class="text-[1.125rem]/[1.4] font-semibold">
                    {{ ctx.container.value.title }}
                </h1>

                <p v-if="failure" class="px-[0.1rem] py-2 text-destructive">{{ failure }}</p>
                <p v-else-if="loading" class="px-[0.1rem] py-2 text-muted-foreground select-none">Loading…</p>
                <p v-else-if="entries.length === 0" class="px-[0.1rem] py-2 text-muted-foreground select-none">
                    This thread has no messages yet.
                </p>

                <!--
                The same mail as `MailMessage.vue` draws, several times over: a conversation is a stack
                of messages, not a stack of boxes. Unopened ones are a line each.

                `collapsible` only when there is something to collapse *past*. A conversation of one is
                a mail (ADR 0027), and a mail whose header folds it away to a single line — leaving an
                empty pane with one row in it — is a control that can only ever make the view worse.
            -->
                <MailEntry
                    v-for="entry in entries"
                    :key="entry.container.id"
                    :ctx="ctx"
                    :container="entry.container"
                    :info="entry.info"
                    :open="entry.open"
                    :collapsible="entries.length > 1"
                    detailed
                    @toggle="toggle(entry)"
                >
                    <!--
                        Under **every** message that is open, answering that one.

                        It used to be one set of buttons under the whole conversation, aimed at the last
                        message, and hidden the moment a reply existed. Both halves were wrong. A reader
                        scrolled up to the mail that asked the question answers *it*, and a thread that
                        has moved on threads a reply to its last message under the wrong parent at the
                        far end — and "you are already writing one" is not a reason to refuse a forward
                        of something else in the same conversation. Every press makes a draft; the stack
                        below is where they go.
                    -->
                    <MailActions
                        :ctx="ctx"
                        :container="entry.container"
                        :info="entry.info"
                        :subject="ctx.container.value.title"
                        @started="started"
                    />
                </MailEntry>
            </div>
        </ScrollArea>

        <!--
            Every unsent reply, inside the conversation it belongs to. One of them is the composer and
            the rest are rows: three sets of To, Cc, Subject and a writing box stacked in the bottom
            seventy per cent of a pane is not a way to write any of them, and nothing on screen said
            which one the caret was in. The open one is the newest unless a row was opened, which is
            the one just started by Reply and the one a conversation is usually carrying.

            The pane's floor rather than the last block of the scroller: a composer is where you write,
            and a short conversation left it floating halfway up an empty pane with the reader's eye
            nowhere near it. This is where every mail client and every chat window puts the box.
        -->
        <ScrollArea v-if="drafts.length > 0" class="max-h-[70%] flex-none">
            <template v-for="draft in drafts" :key="draft.id">
                <MailDraft
                    v-if="draft.id === edited?.id"
                    ref="replies"
                    :ctx="ctx"
                    :draft="draft"
                    :autofocus="justStarted(draft)"
                    @sent="load({ quiet: true })"
                    @discarded="discarded"
                />
                <!-- Indented to the composer's own gutter (`px-5`), so the rows and the box under them
                     are one stack rather than two panels. -->
                <div v-else class="px-[0.85rem] py-[0.15rem]">
                    <MailDraftRow :ctx="ctx" :draft="draft" :preview="previews.get(draft.id)" @edit="edit(draft)" />
                </div>
            </template>
        </ScrollArea>
    </div>
</template>
