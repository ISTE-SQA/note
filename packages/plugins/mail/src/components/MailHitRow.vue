<script setup lang="ts">
import MailAvatar from "./MailAvatar.vue";
import { containerLoader, folderOfHit } from "../lib/hits";
import { isUpstream } from "../lib/upstream";
import { readMessage, type MessageInfo } from "../lib/config";
import { MarkedText } from "@note/ui/snippet";
import { RelativeTime } from "@note/ui/time";
import type { ContainerContext, ContainerSearchHit } from "@note/plugin-api";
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
const props = defineProps<{ hit: ContainerSearchHit; ctx: ContainerContext }>();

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
const folder = computed(() => folderOfHit(props.hit));
</script>

<template>
    <div class="mail-hit" data-testid="mail-hit">
        <MailAvatar :info="info ?? null" />
        <span class="mail-hit-body">
            <span class="mail-hit-head">
                <span v-if="sender" class="mail-hit-sender">{{ sender }}</span>
                <RelativeTime v-if="when" :value="when" class="mail-hit-when" />
                <span v-if="folder" class="mail-hit-folder">{{ folder }}</span>
            </span>
            <span class="mail-hit-subject">{{ hit.title || "(no subject)" }}</span>
            <MarkedText v-if="hit.snippet" :text="hit.snippet" class="mail-hit-text" />
        </span>
    </div>
</template>
