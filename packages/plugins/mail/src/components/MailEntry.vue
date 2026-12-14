<script setup lang="ts">
import MailBody from "./MailBody.vue";
import MailAvatar from "./MailAvatar.vue";
import { senderLabel, whenLabel, type MessageInfo } from "../lib/config";
import { registerBody } from "../lib/finder";
import { startMailDrag } from "../lib/drag";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onBeforeUnmount, ref, useTemplateRef, watch } from "vue";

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
 * **This mail, on paper** — the light/dark switch in the header (`lib/dark.ts`, `MailHtmlView.vue`).
 *
 * A dark reader is shown a mail with the sender's lightness flipped, which is a guess about somebody
 * else's design and is sometimes wrong: a colour chart, a mail that is mostly one photograph, a design
 * that has to be seen as it was sent. The escape is per message and it lasts as long as the message is
 * on screen — a mail is read once, and a mailbox-wide preference is a settings page for a decision
 * nobody wants to make in advance.
 *
 * It sits in the header rather than under the body, where it used to, because that is where controls
 * *about* a message belong and because the bottom of a long mail is a place nobody is when they decide
 * they cannot read it.
 */
const onPaper = ref(false);

/** Whether this mail is drawn as the sender's own document, which is the only kind there is a switch for. */
const senderDocument = ref(false);

const readerIsDark = computed(() => props.ctx.platform.theme.value === "dark");

/** Nothing to offer a light reader: the mail is already on paper, and the switch would be a no-op. */
const canSwitch = computed(() => props.open && senderDocument.value && readerIsDark.value);

function toggleOnPaper(): void {
    onPaper.value = !onPaper.value;
}

/**
 * **Everybody it went to** (2026-12-14). The To and Cc lines are one line each and cut at the edge,
 * which on a reply-all to a committee — or on any phone — hid most of the people the mail was sent
 * to, with no way to see them. They open to the whole list, wrapped, the way every mail client's
 * "details" does; the control is there only when something is actually cut, or when it is open.
 */
const recipientsOpen = ref(false);
const recipientsCut = ref(false);
const recipientsEl = useTemplateRef<HTMLElement>("recipientsEl");

/** Whether either line is wider than the space it is drawn in, and so cut. */
function measureRecipients(): void {
    const lines = recipientsEl.value?.querySelectorAll<HTMLElement>("[data-recipients]") ?? [];
    recipientsCut.value = [...lines].some((line) => line.scrollWidth > line.clientWidth + 1);
}

const recipientsSize = new ResizeObserver(measureRecipients);
watch(recipientsEl, (element, was) => {
    if (was) {
        recipientsSize.unobserve(was);
    }
    if (element) {
        recipientsSize.observe(element);
        measureRecipients();
    }
});
onBeforeUnmount(() => recipientsSize.disconnect());

function toggleRecipients(): void {
    if (recipientsCut.value || recipientsOpen.value) {
        recipientsOpen.value = !recipientsOpen.value;
    }
}

/**
 * This mail's body, for the panel's own `Ctrl+F` (ADR 0059).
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
        // (ADR 0027) and is its own scope, which the registry answers by keying on the message too.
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
                <!--
                    The recipients open in place. The clicks stop here: the header around them is what
                    collapses the message, and asking who else got a mail is not asking to close it.
                -->
                <div
                    v-if="open && detailed && (info.to.length > 0 || info.cc.length > 0)"
                    ref="recipientsEl"
                    class="mail-recipients flex min-w-0 items-start gap-1 text-[0.8125rem] text-muted-foreground"
                    :class="(recipientsCut || recipientsOpen) && 'cursor-pointer'"
                    :data-open="recipientsOpen || undefined"
                    data-testid="mail-recipients"
                    @click.stop="toggleRecipients"
                >
                    <div class="min-w-0 flex-auto">
                        <p
                            v-if="info.to.length > 0"
                            data-recipients
                            :class="recipientsOpen ? 'wrap-anywhere' : 'truncate'"
                        >
                            to {{ info.to.join(", ") }}
                        </p>
                        <p
                            v-if="info.cc.length > 0"
                            data-recipients
                            :class="recipientsOpen ? 'wrap-anywhere' : 'truncate'"
                        >
                            cc {{ info.cc.join(", ") }}
                        </p>
                    </div>
                    <button
                        v-if="recipientsCut || recipientsOpen"
                        type="button"
                        class="grid size-5 shrink-0 cursor-pointer place-items-center rounded-[calc(var(--radius)-4px)] hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring"
                        :aria-expanded="recipientsOpen"
                        :aria-label="recipientsOpen ? 'Show fewer recipients' : 'Show all recipients'"
                        :data-tip="recipientsOpen ? 'Show less' : 'Show all recipients'"
                        data-testid="mail-recipients-toggle"
                        @click.stop="toggleRecipients"
                        @keydown.enter.stop
                        @keydown.space.stop
                    >
                        <svg
                            viewBox="0 0 24 24"
                            width="14"
                            height="14"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            aria-hidden="true"
                            :class="recipientsOpen && 'rotate-180'"
                        >
                            <path d="m6 9 6 6 6-6" />
                        </svg>
                    </button>
                </div>
                <!-- Closed: the opening words, which is what tells you whether this is the message you
                     were looking for without opening every one of them. -->
                <p v-else-if="!open" class="m-0 truncate text-[0.8125rem] text-muted-foreground">{{ info.preview }}</p>
            </div>

            <div class="flex items-center gap-1">
                <!--
                    Stops the click and the keys: this button is inside the header, and the header is
                    what opens and closes the message. Without it, switching a mail to paper in a
                    conversation would also collapse the mail you switched.
                -->
                <button
                    v-if="canSwitch"
                    type="button"
                    class="grid size-6 shrink-0 cursor-pointer place-items-center rounded-[calc(var(--radius)-4px)] text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring"
                    :aria-pressed="onPaper"
                    :aria-label="onPaper ? 'Adapt this mail to the dark theme' : 'Show this mail in light mode'"
                    :data-tip="onPaper ? 'Adapt to the dark theme' : 'Show in light mode'"
                    data-testid="mail-light-mode"
                    @click.stop="toggleOnPaper"
                    @keydown.enter.stop="toggleOnPaper"
                    @keydown.space.stop.prevent="toggleOnPaper"
                >
                    <!-- The icon is what you get, not what you have: a sun switches the mail to light. -->
                    <svg
                        v-if="!onPaper"
                        viewBox="0 0 24 24"
                        width="14"
                        height="14"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        aria-hidden="true"
                    >
                        <circle cx="12" cy="12" r="4" />
                        <path
                            d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"
                        />
                    </svg>
                    <svg
                        v-else
                        viewBox="0 0 24 24"
                        width="14"
                        height="14"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        aria-hidden="true"
                    >
                        <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
                    </svg>
                </button>

                <span class="text-[0.8125rem] whitespace-nowrap text-muted-foreground" :data-tip="info.date">{{
                    whenLabel(info.date)
                }}</span>
            </div>
        </div>

        <MailBody
            v-if="open"
            ref="bodyEl"
            :ctx="ctx"
            :container="container"
            :info="info"
            :light="onPaper"
            @sender-document="senderDocument = $event"
        />

        <!-- What can be done about this mail — Reply, Reply all, Forward — passed in by whoever is
             drawing the conversation, because what those buttons make is a draft filed somewhere and
             this component knows nothing about drafts. Inside the article and under the body, so the
             three buttons belong to the message above them rather than floating between two of them;
             only while it is open, because a collapsed row is one line and a line with three buttons
             on it is a toolbar. -->
        <div v-if="open" class="empty:hidden"><slot /></div>
    </article>
</template>
