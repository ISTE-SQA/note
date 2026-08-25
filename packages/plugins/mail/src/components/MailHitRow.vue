<script setup lang="ts">
import MailAvatar from "./MailAvatar.vue";
import { containerLoader, placeOfHit } from "../lib/hits";
import { isUpstream } from "../lib/upstream";
import { readMessage, type MessageInfo } from "../lib/config";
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
 */
const props = defineProps<{
    hit: ContainerSearchHit;
    ctx: HitRowContext;
    /**
     * Which account and which mailbox, already relative to where the reader is standing (ADR 0064).
     * The shell works it out; this row picks the levels a person would say out loud.
     */
    location: HitLocation;
}>();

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
 * What the avatar and the name are drawn from.
 *
 * An upstream hit is given the same shape with the two fields it has, rather than a second appearance
 * for the same thing: the circle's colour is a pure function of the address, so a mail found on the
 * server and the same mail once it is mirrored are the same colour.
 */
const info = computed<MessageInfo | undefined>(() => {
    if (stored.value) {
        return stored.value;
    }
    const from = upstream.value?.by;
    return from
        ? ({ from, fromName: "", to: [], cc: [], date: upstream.value?.at ?? "" } as unknown as MessageInfo)
        : undefined;
});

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
    <div class="mail-hit" data-testid="mail-hit">
        <MailAvatar :info="info ?? null" />
        <span class="mail-hit-body">
            <!--
                Who, and where — and "where" shrinks to nothing as the reader gets closer to it
                (ADR 0064): "Personal / INBOX" in the palette, "INBOX" in the account, nothing inside
                the folder itself. The date goes to the far edge, where a mail client puts it.
            -->
            <span class="mail-hit-head">
                <span v-if="sender" class="mail-hit-sender">{{ sender }}</span>
                <span v-if="place" class="mail-hit-where">{{ place }}</span>
                <RelativeTime v-if="when" :value="when" class="mail-hit-when" />
            </span>
            <!--
                The subject and the words that matched on **one** line, in that order, the way every
                mail list writes them. Two lines put the location line, the subject and the quote in a
                stack of three, and a result list of those is a wall — the subject is a heading for the
                quote rather than a thing of its own.
            -->
            <span class="mail-hit-line">
                <span class="mail-hit-subject">{{ hit.title || "(no subject)" }}</span>
                <MarkedText v-if="hit.snippet" :text="hit.snippet" class="mail-hit-text" />
            </span>
        </span>
    </div>
</template>
