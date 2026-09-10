<script setup lang="ts">
import MailActions from "../components/MailActions.vue";
import { ScrollArea } from "@note/ui/scroll-area";
import { revealIn } from "@note/ui/lib/reveal";
import MailDraft from "../components/MailDraft.vue";
import { containerFromDrag, isContainerDrag } from "@note/editor-document";
import MailEntry from "../components/MailEntry.vue";
import { readMessage, type MessageInfo } from "../lib/config";
import { markRead } from "../lib/read";
import { registerThread, takeRevealed } from "../lib/navigators";
import { everyChild } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, nextTick, onMounted, ref, shallowRef, useTemplateRef } from "vue";

/**
 * A conversation: its messages in the order they happened, and a composer under them.
 *
 * **A conversation of one is drawn as a mail** (ADR 0090). Every mirrored message is inside a thread
 * now, including the receipt nobody will ever answer, so this is the view for most mail as well as
 * for a long exchange. The difference is one line of template: with a single message there is nothing
 * to collapse it *to*, so it is not collapsible and its header stops being a control. What is left is
 * what `MailMessage.vue` draws, which was always the intention — one mail and a conversation are the
 * same thing on screen, differing only in how many of them there are.
 *
 * The last message is the state of the conversation, which is what the composer answers and what the
 * view opens expanded.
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
 */
const drafts = shallowRef<Container[]>([]);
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

const last = computed(() => entries.value.at(-1));

const paneEl = ref<HTMLElement>();

/**
 * What actually scrolls, which is not the element this component writes: the conversation is a
 * `ScrollArea` (CLAUDE.md §3) and reka puts the scrolling box one level in. A `computed` because the
 * viewport does not exist until this has mounted.
 */
const scrollEl = computed(
    () => paneEl.value?.querySelector<HTMLElement>(".mail-scroll > [data-slot=scroll-area-viewport]") ?? undefined
);

/**
 * Showing one message of this conversation, because somebody searched for it (ADR 0060).
 *
 * A thread opens with its last message expanded and the rest as one line each, which is how a
 * conversation is read and exactly wrong for a hit in the third mail of eight: the words somebody
 * searched for are behind a collapsed row, and the reader is told the search found something and then
 * shown a conversation with no sign of it.
 *
 * `false` when this conversation does not hold that message — the caller then falls back to opening
 * it on its own, and to leaving the request for a conversation that has not been drawn yet.
 */
function show(messageId: string): boolean {
    const entry = entries.value.find((candidate) => candidate.container.id === messageId);
    if (!entry) {
        return false;
    }
    if (!entry.open) {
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
 * Whether this draft was just started, and so should have the caret in it.
 *
 * Pressing Reply on a mail that was sitting on its own in a folder *moves* it: the mail becomes a
 * conversation, and the reader is taken from the message they were looking at to the thread it is now
 * in (`MailActions.vue`). The view they were in is gone, so there is no piece of view state that can
 * carry "focus what I just made" across — and a module-level flag would be a second answer to a
 * question the container already answers. Its age is the signal: a draft made seconds ago is the one
 * the person is about to type in, whichever route they arrived by.
 *
 * The window is generous because the gap it spans is a container move, a navigation and a mount over
 * a websocket, and short because a draft opened tomorrow must not steal the keyboard.
 */
function fresh(draft: Container): boolean {
    return Date.now() - Date.parse(draft.createdAt) < 20_000;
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
        const children = await everyChild(props.ctx.containers, props.ctx.containerId);
        const rows = children
            .filter((container) => container.type === "mail-message")
            .map((container) => ({ container, info: readMessage(container), open: false }));
        rows.sort((left, right) => Date.parse(left.info.date) - Date.parse(right.info.date));
        drafts.value = children.filter((container) => container.type === "mail-draft");
        if (opened.value.length > 0) {
            // Reading already under way: put back exactly what was open.
            for (const row of rows) {
                row.open = opened.value.includes(row.container.id);
            }
        } else {
            // The last message open, the rest collapsed — a thread is read from the bottom, and one
            // that opens with fifteen expanded mails is one you have to scroll to the end of before
            // reading.
            const lastRow = rows.at(-1);
            if (lastRow) {
                lastRow.open = true;
                opened.value = [lastRow.container.id];
            }
        }
        entries.value = rows;

        // Asked for while this conversation was still mounting: a search hit under the account, three
        // mounts ago. See `lib/navigators.ts`.
        const wanted = takeRevealed(props.ctx.containerId);
        if (wanted) {
            show(wanted);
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
        if (rows.some((row) => !row.info.seen)) {
            markRead(props.ctx, props.ctx.containerId);
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

/**
 * The reply was thrown away. The conversation stays, because it is the mail (ADR 0090).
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
        clearTimeout(pending);
        pending = setTimeout(() => void load({ quiet: true }), 200);
    });
    props.ctx.onDispose(() => {
        clearTimeout(pending);
        stop();
    });
});

/** The boxes drawing the unsent replies; the first is the one the thread offers a drop to. */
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
    // Written into the draft's own document rather than handed down to the box drawing it: a reply is
    // a container and its text is a CRDT, so the editor mounted on it shows the embed arrive. The
    // first draft, which is the one the thread shows the reader as *the* reply being written.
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
                a mail (ADR 0090), and a mail whose header folds it away to a single line — leaving an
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
                />

                <!--
                Answering the *last* message, because that is the state of the conversation: a reply to
                the first mail of a thread that has moved on answers something everybody stopped talking
                about, and threads it under the wrong parent at the far end.

                Under the conversation and scrolling with it, not pinned to the floor of the pane: three
                buttons standing on the bottom edge of a window with a hand's width of nothing above
                them belong to the window rather than to the mail, and read as chrome. And not at all
                once a reply is open below — the answer to "reply to this" is already on screen.
            -->
                <MailActions
                    v-if="last && drafts.length === 0"
                    :ctx="ctx"
                    :container="last.container"
                    :info="last.info"
                    :subject="ctx.container.value.title"
                    @started="load({ quiet: true })"
                />
            </div>
        </ScrollArea>

        <!--
            Every unsent reply, inside the conversation it belongs to. It is a container, so it is still
            here tomorrow and in the tree meanwhile.

            The pane's floor rather than the last block of the scroller: a composer is where you write,
            and a short conversation left it floating halfway up an empty pane with the reader's eye
            nowhere near it. This is where every mail client and every chat window puts the box.
        -->
        <ScrollArea v-if="drafts.length > 0" class="max-h-[70%] flex-none">
            <MailDraft
                v-for="draft in drafts"
                ref="replies"
                :key="draft.id"
                :ctx="ctx"
                :draft="draft"
                :autofocus="fresh(draft)"
                @sent="load({ quiet: true })"
                @discarded="discarded"
            />
        </ScrollArea>
    </div>
</template>
