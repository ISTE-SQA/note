<script setup lang="ts">
import MailDraft from "../components/MailDraft.vue";
import MailEntry from "../components/MailEntry.vue";
import { ScrollArea } from "@note/ui/scroll-area";
import { revealIn } from "@note/ui/lib/reveal";
import { readMessage, type MessageInfo } from "../lib/config";
import { justStarted, readDraft } from "../lib/draft";
import { inboxFor } from "../lib/folders";
import { showFolder } from "../lib/navigators";
import { everyChild, maybeContainer } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { nextTick, onMounted, ref, shallowRef } from "vue";

/**
 * A draft opened on its own — from the tree, from search, from a link.
 *
 * The composer is `MailDraft.vue` and takes the draft as a prop: a conversation passes one of its
 * children, and this passes the container it *is*. What this adds is the subject as a heading, and —
 * for a reply — the conversation it answers, above the box.
 */
const props = defineProps<{ ctx: ContainerContext }>();

interface Entry {
    container: Container;
    info: MessageInfo;
    open: boolean;
}

/**
 * The mail this draft answers, and the rest of its conversation, read-only above the composer.
 *
 * A reply starts empty and is quoted only when it is sent (`trail.ts`), on the understanding that the
 * thread is drawn right above the box. Inside the conversation it is. Opened from the Drafts folder —
 * which lists a reply through a link to the draft, not to its thread — or from the tree or search, it
 * was a To line, a `Re:` and an empty box, with nothing to say what was being answered.
 *
 * So the messages are drawn here as the thread draws them, with the one being answered open and the
 * rest a line each. Nothing more: no Reply under them, because this view is one draft and starting
 * another from it would put the new one somewhere this view does not draw. And nothing is marked read,
 * because looking at your own unsent reply is not reading what arrived. A draft written straight into
 * a folder — a new mail — has no conversation, and one the reader may not see past is left as the box
 * it was.
 */
const history = shallowRef<Entry[]>([]);
let threadId: string | undefined;
/**
 * Which of the two layouts this is, settled once by the parent alone and **before the composer is
 * drawn**. Deciding it by whether any history has arrived would switch layouts under a composer that is
 * already mounted, which rebuilds its editor and takes the caret out of a reply just started. The
 * parent is answered from this machine's copy, so the wait is not one anybody sees; a lookup that
 * fails is a box with nothing above it rather than no box.
 */
const inThread = ref<boolean>();

async function loadHistory(): Promise<void> {
    const draft = props.ctx.container.value;
    if (inThread.value === undefined) {
        const parent = draft.parentId
            ? await maybeContainer(props.ctx.containers, draft.parentId).catch(() => undefined)
            : undefined;
        threadId = parent?.type === "mail-thread" ? parent.id : undefined;
        inThread.value = threadId !== undefined;
    }
    if (!threadId) {
        return;
    }
    const children = await everyChild(props.ctx.containers, threadId).catch(() => [] as Container[]);
    const rows = children
        .filter((child) => child.type === "mail-message")
        .map((container) => ({ container, info: readMessage(container), open: false }));
    rows.sort((left, right) => Date.parse(left.info.date) - Date.parse(right.info.date));
    // A reload keeps what the reader opened. Fresh, it is the message answered — or the last one, for a
    // draft that does not say (one the agent made) or whose message has since gone.
    const before = new Set(history.value.filter((entry) => entry.open).map((entry) => entry.container.id));
    const answering = readDraft(draft).answering;
    const answered = rows.find((row) => row.container.id === answering) ?? rows.at(-1);
    for (const row of rows) {
        row.open = before.size > 0 ? before.has(row.container.id) : row === answered;
    }
    const first = history.value.length === 0;
    history.value = rows;
    if (first && answered && rows.length > 1) {
        void scrollTo(answered.container.id);
    }
}

function toggle(entry: Entry): void {
    entry.open = !entry.open;
    history.value = [...history.value];
}

const paneEl = ref<HTMLElement>();

/** Only the viewport this view owns is scrolled; see `MailThread.scrollToMessage` for why not `scrollIntoView`. */
async function scrollTo(messageId: string): Promise<void> {
    await nextTick();
    const viewport = paneEl.value?.querySelector<HTMLElement>(".mail-scroll > [data-slot=scroll-area-viewport]");
    if (viewport) {
        await revealIn(viewport, () => viewport.querySelector<HTMLElement>(`[data-container="${messageId}"]`));
    }
}

onMounted(() => {
    void loadHistory();
    // A mail arriving in the conversation while the reply is being written is the one thing that most
    // changes what to write. Structure only, and coalesced as the thread does; the draft's own edits
    // are its composer's business.
    let pending: ReturnType<typeof setTimeout> | undefined;
    const stop = props.ctx.containers.onChanged((event) => {
        if (!threadId || event.parentId !== threadId || event.change === "content") {
            return;
        }
        if (event.containerId === props.ctx.containerId) {
            return;
        }
        clearTimeout(pending);
        pending = setTimeout(() => void loadHistory(), 200);
    });
    props.ctx.onDispose(() => {
        clearTimeout(pending);
        stop();
    });
});

/**
 * Discarded from here, there is nothing left to draw: the shell drops a deleted container and this
 * view with it.
 *
 * Discarding used to be able to take the conversation with it as well, and this had somewhere to send
 * the reader. Since ADR 0027 it cannot: a thread holding one message is a mail, and throwing away a
 * reply written in it leaves it standing. So a thrown-away draft leaves the reader where the shell
 * puts them, which for a mail nobody wanted is the honest answer.
 */
function gone(): void {
    props.ctx.log.debug("the draft is gone", { containerId: props.ctx.containerId });
}

/**
 * Where the reader goes when this mail has gone, **looked up now rather than then**.
 *
 * The lookup is a walk up to the account and a listing of it, and the one moment it must not be started
 * is the moment it is needed. Sending finishes by *deleting the draft*, the shell drops a deleted
 * container, and an embedded composer is disposed by the list around it as soon as that news arrives —
 * so a walk begun after the send races a context being torn down, loses, and fails the way a `catch`
 * cannot tell from "this account has no inbox": silently, leaving the reader exactly where the change
 * was meant to move them from. That is what it did the first time it was tried.
 *
 * Started at mount, it has resolved long before anybody presses Send, and the answer is a container id
 * that needs no live context to use.
 */
const inbox = inboxFor(props.ctx, props.ctx.container.value).catch(() => undefined);

/**
 * **Sent** is different from discarded, and this is the whole of why it has a handler: somebody who has
 * just sent a mail has finished, and finishing has a destination. Leaving them on a view of a container
 * that no longer exists is what the shell does with any deleted container, and here it means the one
 * deliberate act in the plugin ends on an empty pane.
 *
 * The inbox, then — and where to put it is the harder half. This same view is the composer in a folder's
 * reading pane as well as a tab, because `ui.embed` mounts a container's own view, and there the reader
 * is looking at the client *around* this box. A tab opened over that would be a second mail client
 * beside the one they are using, with the rail still sitting on `Drafts`.
 *
 * So the embedded case asks the mounted clients to move ({@link showFolder}) and only falls through to
 * a tab when none of them can — which is every case where this composer is the whole screen. `exact`
 * (ADR 0028), because the folder is another container and not something to capture inside this one.
 *
 * Nothing happens at all for an account whose inbox cannot be named ({@link inboxFor}): the mail still
 * went and the toast still said so, and refusing to guess at a folder beats opening the wrong one on
 * the way out.
 */
async function sent(): Promise<void> {
    gone();
    const folder = await inbox;
    if (!folder) {
        return;
    }
    if (props.ctx.mode === "embed" && (await showFolder({ folderId: folder.id, subject: folder.title }))) {
        return;
    }
    props.ctx.ui.open(folder.id, { exact: true });
}

/**
 * The caret goes into a mail that has just been started, exactly as it does for a reply.
 *
 * This is the only view a **new** mail is ever drawn in — New message makes the draft and shows it,
 * in the reading pane on a wide pane and in a tab on a narrow one — so without this the one thing
 * somebody pressing that button is about to do needs a click first. A draft they have come back to is
 * left alone: opening one from the tree to read what is in it must not take the keyboard
 * (`justStarted`).
 */
const autofocus = justStarted(props.ctx.container.value);
</script>

<template>
    <!--
        Top to bottom, with the writing box taking whatever is left.

        This used to put a scrolling column above the composer, so a draft opened on its own — a *new*
        mail, with nothing to reply to — hung at the bottom of the pane under a field of empty space,
        and the box to write in stopped growing at 12rem. There is nothing above a new mail: the
        heading is a line, and the rest of the pane is the mail.
    -->
    <!--
        A reply is laid out as its conversation is (`MailThread.vue`): the messages scroll, and the box
        sits on the floor of the pane sized by what has been written.
    -->
    <div v-if="inThread" ref="paneEl" class="mail-single" :data-mode="ctx.mode" data-slot="mail-draft-view">
        <ScrollArea class="mail-scroll min-h-0 flex-auto">
            <div class="mail-scroll-body flex flex-col gap-3" data-slot="mail-draft-history">
                <h1 v-if="ctx.mode === 'full'" class="text-[1.125rem]/[1.4] font-semibold">
                    {{ ctx.container.value.title }}
                </h1>
                <MailEntry
                    v-for="entry in history"
                    :key="entry.container.id"
                    :ctx="ctx"
                    :container="entry.container"
                    :info="entry.info"
                    :open="entry.open"
                    :collapsible="history.length > 1"
                    detailed
                    @toggle="toggle(entry)"
                />
            </div>
        </ScrollArea>
        <ScrollArea class="max-h-[70%] flex-none">
            <MailDraft
                :ctx="ctx"
                :draft="ctx.container.value"
                :autofocus="autofocus"
                :after-send="sent"
                @discarded="gone"
            />
        </ScrollArea>
    </div>
    <div v-else-if="inThread === false" class="mail-single" :data-mode="ctx.mode" data-slot="mail-draft-view">
        <h1 v-if="ctx.mode === 'full'" class="flex-none px-5 pt-4 text-[1.125rem]/[1.4] font-semibold">
            {{ ctx.container.value.title }}
        </h1>
        <MailDraft
            :ctx="ctx"
            :draft="ctx.container.value"
            :autofocus="autofocus"
            :fill="ctx.mode === 'full'"
            :after-send="sent"
            @discarded="gone"
        />
    </div>
</template>
