<script setup lang="ts">
import type { ContainerContext } from "@note/plugin-api";
import { onBeforeUnmount, onMounted, ref } from "vue";

/**
 * An invitation on a message, drawn as **the event**.
 *
 * A message carrying an `invite.ics` is an appointment, and a chat client that shows it as a file
 * called `invite.ics` has turned the thing being said into an attachment about it. Inside this
 * product there is something better available: if the invitation names an event that exists here and
 * this person may read it, the *real* event is mounted — the calendar's own embed, live, so a meeting
 * that moves is not a stale sentence in a transcript.
 *
 * It is mounted through `ctx.ui.embed`, which is the only way an embed crosses plugins: this file
 * knows that events exist and knows nothing about how one is drawn (§2.5, §5).
 *
 * Whether the invitation is one of ours is `calendar.readInvitation`'s answer, not a rule reproduced
 * here — the `UID` convention belongs to the calendar. An invitation from a stranger's Outlook
 * resolves to nothing and falls back to the file, which is still exactly what it is.
 */
const props = defineProps<{
    ctx: ContainerContext;
    /** The iCalendar bytes, already read off the attachment. */
    ics: string;
}>();

const emit = defineEmits<{ resolved: [boolean] }>();

const holder = ref<HTMLElement>();
const drawn = ref(false);
let dispose: (() => void) | undefined;

onMounted(async () => {
    const calendar = await props.ctx.capabilities.get("calendar.readInvitation");
    if (!calendar) {
        emit("resolved", false);
        return;
    }
    try {
        const answer = (await calendar.invoke({ ics: props.ics })) as {
            events?: { containerId?: string }[];
        };
        const containerId = answer?.events?.[0]?.containerId;
        if (!containerId || !holder.value) {
            emit("resolved", false);
            return;
        }
        dispose = await props.ctx.ui.embed(containerId, holder.value, { mode: "embed", readonly: true });
        // Whether there was anything behind that id. The shell draws a placeholder for a container
        // that has been deleted or was never ours, which is right inside a document and wrong here:
        // this is an *offer* to show the event instead of the file, and an offer that comes back as a
        // grey box saying "no access" is worse than the `invite.ics` it replaced. So it goes, and the
        // file — the last honest copy of the invitation — comes back in its place.
        if (holder.value.dataset.noteEmbedState === "unavailable") {
            dispose();
            dispose = undefined;
            emit("resolved", false);
            return;
        }
        drawn.value = true;
        emit("resolved", true);
    } catch (error) {
        props.ctx.log.debug("could not draw the invitation as an event", { error: String(error) });
        emit("resolved", false);
    }
});

onBeforeUnmount(() => dispose?.());
</script>

<template>
    <div
        v-show="drawn"
        ref="holder"
        class="mt-[0.35rem] max-w-full overflow-hidden rounded-lg border border-border data-[note-embed-size=natural]:w-fit"
        data-slot="chat-invitation"
    ></div>
</template>
