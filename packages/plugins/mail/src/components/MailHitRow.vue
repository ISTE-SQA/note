<script setup lang="ts">
import MailAvatar from "./MailAvatar.vue";
import { containerLoader, placeOfHit } from "../lib/hits";
import { isUpstream, senderOf } from "../lib/upstream";
import { readMessage, type MessageInfo } from "../lib/config";
import { markWords, queryWords } from "@note/ui/lib/snippet";
import { MarkedText } from "@note/ui/snippet";
import { RelativeTime } from "@note/ui/time";
import type { ContainerSearchHit, HitLocation, HitRowContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, shallowRef, watch } from "vue";

/**
 * One mail, drawn as a mail (ADR 0059).
 *
 * The shell's row is icon, title, path, snippet — which for a mail is the subject, the mailbox and the
 * words that matched, and leaves out the two things every mail client puts first: **who sent it and
 * when**. Somebody searching a mailbox is very often searching *for a person*, and a list that makes
 * them open each result to find out whose it is has answered a different question.
 *
 * The face and the initials are the list's own, so a result and the row it will land on look like the
 * same mail. The container is fetched — the index has no idea what a sender is — and until it arrives
 * the row draws the subject and the snippet, which is what the hit already carries.
 *
 * **None of that is true of a row for the mail you are already reading.** A place inside it is not a
 * mail to be identified; it is a position in one that is open, whose sender and date are on screen
 * above the panel. Those rows are the words and nothing else — see the template.
 */
const props = defineProps<{
    hit: ContainerSearchHit;
    ctx: HitRowContext;
    /**
     * Which account and which mailbox, already relative to where the reader is standing (ADR 0064).
     * The shell works it out; this row picks the levels a person would say out loud.
     */
    location: HitLocation;
    /** What was searched for, so the words can be marked in the names this row draws. */
    query?: string;
}>();
/** The query's words, marked in the names and places below; the snippet arrives marked already. */
const words = computed(() => queryWords(props.query ?? ""));

const container = shallowRef<Container>();

watch(
    () => props.hit.containerId,
    (id) => {
        container.value = undefined;
        // An upstream hit (ADR 0062) names the *searched* container, because the mail it found has
        // never been mirrored and has no id here. Asking for it would be asking about the account.
        if (id && props.hit.type === "mail-message") {
            void containerLoader(props.ctx)(id).then((found) => {
                if (props.hit.containerId === id && found?.type === "mail-message") {
                    container.value = found;
                }
            });
        }
    },
    { immediate: true }
);

/**
 * A hit from the mail server rather than from the index carries its own sender and date, because the
 * message it names has no container here to read them from.
 */
const upstream = computed(() => (isUpstream(props.hit.locator) ? props.hit.locator.upstream : undefined));

const stored = computed(() => (container.value ? readMessage(container.value) : undefined));

/**
 * What the avatar and the name are drawn from: the container when it is here, the hit's own fields
 * when the mail has never been mirrored. `senderOf` is what makes those two the same shape — see it
 * for what went wrong when they were not.
 */
const info = computed<MessageInfo | undefined>(() => stored.value ?? senderOf(upstream.value));

const sender = computed(() => info.value?.fromName || info.value?.from || "");
const when = computed(() => stored.value?.date || upstream.value?.at || "");
/**
 * The mailbox this view is showing, which the shell cannot know (ADR 0064).
 *
 * An account is **one container** holding every folder, so a panel attached to it is scoped to all of
 * them however little of that is on screen. `folder` is the key `MailAccount` keeps the open mailbox
 * under, and reading it here is reading the same ref: `view.ref` is memoised per view, and the `ctx` a
 * panel hands its rows is the mounted instance's own. Absent in the two lists that stand nowhere.
 */
const showing = "view" in props.ctx ? props.ctx.view.ref<string | undefined>("folder", undefined) : undefined;

const place = computed(() => placeOfHit(props.location, showing?.value));
</script>

<template>
    <!--
        A place **inside the mail on screen** (ADR 0113): the face, the sender, the mailbox and the date
        are all in the pane behind the panel, and drawing them again — five times, once per match in the
        same message — is the panel answering a question nobody asked (ADR 0064). What is left is the
        words that matched, and, in a conversation with more than one message open, which of them this
        is; `findInMail` puts that in the title and leaves it empty when there is only one.
    -->
    <div v-if="location.here" class="flex min-w-0 flex-col gap-[0.05rem]" data-testid="mail-hit">
        <span v-if="hit.title" class="truncate text-[0.75rem] text-muted-foreground">{{ hit.title }}</span>
        <MarkedText
            v-if="hit.snippet"
            :text="hit.snippet"
            class="line-clamp-2 text-[0.8125rem] [overflow-wrap:anywhere]"
        />
    </div>
    <div v-else class="flex min-w-0 items-start gap-2" data-testid="mail-hit">
        <MailAvatar :info="info ?? null" />
        <!--
            **The body takes the rest of the row**, which is the whole of what makes the line below it
            work. Its default is `flex: 0 1 auto` — as wide as its content — so a short message left the
            column hugging the avatar in the left third of a 646px panel, and the date's `ml-auto` pushed
            it to the far edge of *that* rather than of the row.
        -->
        <span class="flex min-w-0 flex-1 flex-col gap-[0.05rem]">
            <!--
                Who, and where — and "where" shrinks to nothing as the reader gets closer to it
                (ADR 0064): "Personal / INBOX" in the palette, "INBOX" in the account, nothing inside
                the folder itself. The date goes to the far edge, where a mail client puts it.
            -->
            <span class="flex min-w-0 items-baseline gap-[0.4rem] text-[0.75rem]">
                <MarkedText v-if="sender" :text="markWords(sender, words)" class="truncate font-semibold" />
                <!-- Which account and which mailbox is the line's first thing to go (ADR 0064): it is
                     context beside a name that is the answer, so it ellipses rather than pushing the
                     sender out of the panel. -->
                <MarkedText
                    v-if="place"
                    :text="markWords(place, words)"
                    class="min-w-0 shrink-[9] truncate text-muted-foreground"
                />
                <RelativeTime
                    v-if="when"
                    :value="when"
                    class="ml-auto flex-none pl-[0.4rem] whitespace-nowrap text-muted-foreground"
                />
            </span>
            <!--
                The subject and the words that matched on **one** line, in that order, the way every
                mail list writes them. Two lines put the location line, the subject and the quote in a
                stack of three, and a result list of those is a wall — the subject is a heading for the
                quote rather than a thing of its own.
            -->
            <!--
                Two lines rather than one, because of where the match is: a `ts_headline` snippet is
                built around the words that matched, not from the beginning of the mail, so one line
                regularly cut the highlight off the end and left a row quoting the sentence *before* the
                reason it is in the list.
            -->
            <span class="line-clamp-2 text-[0.8125rem] [overflow-wrap:anywhere]">
                <!-- Not bold: the sender above it is what the eye lands on, and two weights in three
                     lines is a row with no shape. -->
                <MarkedText :text="markWords(hit.title || '(no subject)', words)" class="text-foreground" />
                <MarkedText
                    v-if="hit.snippet"
                    :text="hit.snippet"
                    class="mail-hit-quote text-[0.75rem] text-muted-foreground"
                />
            </span>
        </span>
    </div>
</template>

<!--
    The gap between the subject and the quote, drawn rather than typed so that a mail with no snippet
    does not end in a dangling dash. A rule because it is content in a pseudo-element, which is the one
    thing a class list cannot carry — and scoped, because `MarkedText` is a child of this template and a
    parent's scope id lands on a child component's root element.
-->
<style scoped>
.mail-hit-quote::before {
    content: " — ";
}
</style>
