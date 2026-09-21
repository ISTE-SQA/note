<script setup lang="ts">
import MailDraft from "../components/MailDraft.vue";
import { justStarted } from "../lib/draft";
import { inboxFor } from "../lib/folders";
import { showFolder } from "../lib/navigators";
import type { ContainerContext } from "@note/plugin-api";

/**
 * A draft opened on its own — from the tree, from search, from a link.
 *
 * Two lines, because the composer is `MailDraft.vue` and takes the draft as a prop: a conversation
 * passes one of its children, and this passes the container it *is*. The only thing it adds is the
 * subject as a heading, which the conversation does not need because the thread's title is already
 * above it.
 */
const props = defineProps<{ ctx: ContainerContext }>();

/**
 * Discarded from here, there is nothing left to draw: the shell drops a deleted container and this
 * view with it.
 *
 * Discarding used to be able to take the conversation with it as well, and this had somewhere to send
 * the reader. Since ADR 0090 it cannot: a thread holding one message is a mail, and throwing away a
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
 * (ADR 0087), because the folder is another container and not something to capture inside this one.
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
    <div class="mail-single" :data-mode="ctx.mode" data-slot="mail-draft-view">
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
