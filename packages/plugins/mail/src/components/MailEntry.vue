<script setup lang="ts">
import MailBody from "./MailBody.vue";
import MailAvatar from "./MailAvatar.vue";
import { senderLabel, whenLabel, type MessageInfo } from "../lib/config";
import { registerBody } from "../lib/finder";
import { startMailDrag } from "../lib/drag";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { onBeforeUnmount, useTemplateRef } from "vue";

/**
 * **One mail on the page** — the whole of how a message looks, wherever it is read.
 *
 * There used to be two of these. A mail on its own was a heading, a line of who-and-when and the body;
 * a mail inside a thread was a bordered card with a grey bar across the top of it. They drifted apart
 * because they were written for different jobs, and the boxed one lost: a conversation drawn as a
 * stack of framed rectangles reads as a list of *objects* rather than as a sequence of messages, and
 * the frames are what invited each of them to scroll inside itself.
 *
 * So a thread is now what it says it is — the same mail, several times, one under another, separated
 * by a hairline. That is the shape every mail client converges on, and it means there is one component
 * to change when a mail should look different.
 *
 * `collapsible` is the only thing a thread adds. An unopened message is a single line — who, the first
 * words, when — because a conversation you have to scroll to the end of before you can read it is one
 * nobody reads.
 *
 * The default slot is what may be *done* with the mail, drawn under the body while it is open. A
 * conversation puts `MailActions` there for every message it shows, which is the shape a reader
 * expects: you answer the mail you are reading, not the one at the bottom of the thread.
 */
const props = defineProps<{
    ctx: ContainerContext;
    container: Container;
    info: MessageInfo;
    /** Whether the body is shown. Always true for a mail read on its own. */
    open: boolean;
    /** Whether clicking the header opens and closes it — a thread's messages do, a lone mail does not. */
    collapsible?: boolean;
    /** Recipients under the sender. Off for a collapsed row, which has one line to say everything in. */
    detailed?: boolean;
}>();

const emit = defineEmits<{ toggle: [] }>();

function onHeaderClick(): void {
    if (props.collapsible) {
        emit("toggle");
    }
}

/**
 * This mail's body, for the panel's own `Ctrl+F` (ADR 0113).
 *
 * The words are on the screen and the markdown they were rendered from is not, so what answers "where
 * in this mail" is the tree — and only the instance drawing it has one. Registered here rather than in
 * either view because this is the component that draws a body, and both of them draw it through this.
 *
 * `drawn()` answers nothing while the message is collapsed, which is the truth and is what makes a
 * conversation's search cover the mails it has open and no others.
 */
const bodyEl = useTemplateRef<{ $el?: HTMLElement; frameBody?: () => HTMLElement | undefined }>("bodyEl");

onBeforeUnmount(
    registerBody({
        messageId: props.container.id,
        // A conversation is what a message hangs off; a mail nobody replied to hangs off the folder
        // (ADR 0090) and is its own scope, which the registry answers by keying on the message too.
        ...(props.container.parentId ? { threadId: props.container.parentId } : {}),
        label: () => `${senderLabel(props.info)} · ${whenLabel(props.info.date)}`,
        drawn() {
            const body = props.open ? bodyEl.value?.$el : undefined;
            if (!body) {
                return undefined;
            }
            // The sender's document first, then the page around it: that is the order they are read
            // in, and a mail written as plain text has only the second.
            const frame = bodyEl.value?.frameBody?.();
            return {
                roots: frame ? [frame, body] : [body],
                where: body,
                // From `body` and never from the frame: `closest` stops at the document it started in,
                // and the scroller this mail sits in is out here.
                viewport: (body.closest("[data-slot=scroll-area-viewport]") as HTMLElement | null) ?? undefined
            };
        }
    })
);
</script>

<template>
    <!-- `data-container` is how the conversation finds one mail to scroll to; see `MailThread.show`. -->
    <article
        class="mail-entry flex flex-col gap-2 py-3 first-of-type:pt-0"
        :data-container="container.id"
        :data-open="open || undefined"
    >
        <!--
            The header is the drag handle rather than the whole article (ADR 0012), so that selecting
            text inside a message body is still selecting text. It is a `div` and not a `button` even
            when it opens the message: a header carrying an address, recipients and a date is not a
            label, and putting a paragraph of structured text inside a button is how you get a control
            no screen reader can read out sensibly. The role is set only when it does something.
        -->
        <div
            class="grid cursor-grab grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-[0.15rem]"
            :class="
                collapsible &&
                'cursor-pointer rounded-[calc(var(--radius)-2px)] mx-[-0.4rem] my-[-0.25rem] px-[0.4rem] py-1 hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring'
            "
            draggable="true"
            :role="collapsible ? 'button' : undefined"
            :tabindex="collapsible ? 0 : undefined"
            :aria-expanded="collapsible ? open : undefined"
            @click="onHeaderClick"
            @keydown.enter.prevent="onHeaderClick"
            @keydown.space.prevent="onHeaderClick"
            @dragstart="startMailDrag($event, container.id, container.title)"
        >
            <MailAvatar :info="info" />

            <div class="min-w-0">
                <p class="font-semibold">
                    {{ senderLabel(info) }}
                    <span v-if="info.from && info.fromName" class="text-[0.8125rem] font-normal text-muted-foreground"
                        >&lt;{{ info.from }}&gt;</span
                    >
                </p>
                <template v-if="open && detailed">
                    <p v-if="info.to.length > 0" class="truncate text-[0.8125rem] text-muted-foreground">
                        to {{ info.to.join(", ") }}
                    </p>
                    <p v-if="info.cc.length > 0" class="truncate text-[0.8125rem] text-muted-foreground">
                        cc {{ info.cc.join(", ") }}
                    </p>
                </template>
                <!-- Closed: the opening words, which is what tells you whether this is the message you
                     were looking for without opening every one of them. -->
                <p v-else-if="!open" class="m-0 truncate text-[0.8125rem] text-muted-foreground">{{ info.preview }}</p>
            </div>

            <span class="text-[0.8125rem] whitespace-nowrap text-muted-foreground" :data-tip="info.date">{{
                whenLabel(info.date)
            }}</span>
        </div>

        <MailBody v-if="open" ref="bodyEl" :ctx="ctx" :container="container" :info="info" />

        <!-- What can be done about this mail — Reply, Reply all, Forward — passed in by whoever is
             drawing the conversation, because what those buttons make is a draft filed somewhere and
             this component knows nothing about drafts. Inside the article and under the body, so the
             three buttons belong to the message above them rather than floating between two of them;
             only while it is open, because a collapsed row is one line and a line with three buttons
             on it is a toolbar. -->
        <div v-if="open" class="empty:hidden"><slot /></div>
    </article>
</template>
