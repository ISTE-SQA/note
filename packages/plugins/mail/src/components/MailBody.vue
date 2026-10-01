<script setup lang="ts">
import { Button } from "@note/ui/button";
import MailHtmlView from "./MailHtmlView.vue";
import { startMailDrag } from "../lib/drag";
import {
    addToCalendar,
    applyResponse,
    detectEvent,
    invitationAttachments,
    type DetectedEvent
} from "../lib/invitation";
import { splitQuoted } from "../lib/quoted";
import { isInlinePicture, text, type MessageInfo } from "../lib/config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container, RenderMode } from "@note/protocol";
import { CONTENT, EmbedHost, MarkdownView, exportSources } from "@note/editor-document";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";

/**
 * One message's body and its attachments.
 *
 * **The mail is shown as it was sent** whenever the sender wrote any HTML — in an isolated frame
 * (`MailHtmlView.vue`) — because a mail that was written as a layout is not the same document once it
 * has been flattened into a column of text: an invoice, a booking, a newsletter all lose the thing that
 * made them readable.
 *
 * There was a switch here offering the converted markdown as a second view, and it is gone. The
 * markdown has not gone anywhere — it is what the platform stores, what search indexed, what the agent
 * reads, and what a copy into a document produces — but that makes it the *representation*, not a
 * second reading of the mail. Offering both asked the reader a question ("which of these two is the
 * message?") that has one answer, and put a control above every single mail to ask it.
 *
 * A plain-text mail, and anything mirrored before the HTML was kept, is rendered from that markdown
 * with the platform's own renderer. Same component, no choice to make.
 *
 * Attachments are File containers (§7.6), so they are *embedded* rather than drawn here. The file
 * plugin already knows how to preview a PDF and how to refuse to show something nobody has marked
 * safe, and mail is not the place to have a second opinion about either.
 */
const props = defineProps<{
    ctx: ContainerContext;
    container: Container;
    info: MessageInfo;
    /** Draw the sender's document on paper rather than adapted to a dark reader (`MailHtmlView.vue`). */
    light?: boolean;
}>();

/**
 * Whether this mail is being drawn as the sender's own HTML, which is the only thing the light/dark
 * toggle in the header has anything to say about.
 *
 * Announced rather than asked for, because the header is drawn before this component knows: which of
 * the two renderings a message gets depends on a `htmlBlobId` in its config and on the bytes arriving.
 * A mail rendered from markdown is drawn in the reader's own colours and has nothing to put on paper.
 */
const emit = defineEmits<{ "sender-document": [boolean] }>();

/**
 * The sender's own document, when this mail has one, so `Ctrl+F` can look inside it.
 *
 * Passed straight through: the frame belongs to `MailHtmlView.vue` and the search belongs to
 * `MailEntry.vue`, and this is the component between them.
 */
const htmlEl = useTemplateRef<{ body(): HTMLElement | undefined }>("htmlEl");
defineExpose({ frameBody: (): HTMLElement | undefined => htmlEl.value?.body() });

const body = ref("");
const children = shallowRef<Container[]>([]);
const loading = ref(true);
const html = ref("");
const htmlFailure = ref("");

watch(html, (markup) => emit("sender-document", markup.length > 0), { immediate: true });

const htmlBlobId = computed(() => text(props.container, "htmlBlobId"));

/**
 * The markdown body split into what this message says and the conversation it quotes underneath
 * (`lib/quoted.ts`).
 *
 * The second half of the fold: a mail with HTML has its trail folded inside the frame, where the
 * markup is, and a plain-text one has it folded here, where the markdown is. Same reason in both — a
 * reply carries the whole exchange at the bottom, and the exchange is already on the page above it,
 * as the thread (ADR 0027).
 *
 * A second `MarkdownView` rather than one view over the whole body: the quoted half has to be
 * *removable*, and removing it from the DOM is what keeps it out of the panel's `Ctrl+F` as well as
 * off the page — the same thing `hidden` does for the framed mail.
 */
const split = computed(() => splitQuoted(body.value));
const quotedShown = ref(false);

// The reader's decision is about this message's quote. A body that arrives later — the mirror writes
// it after creating the message — or a different mail in the same slot starts folded again.
watch(body, () => {
    quotedShown.value = false;
});

/**
 * What the sender attached — which is not the same set as the message's files.
 *
 * A remote image the reader agreed to load is stored as a file container of this message too
 * (`loadImages`), because that is how this product keeps bytes: addressable, permissioned, and never
 * fetched from a stranger's server twice. But it is not an attachment. A newsletter has fifteen of
 * them, they are already on screen inside the message, and listing them here buries the one thing in
 * the strip that somebody actually sent — the invoice. The same goes for the pictures the sender put
 * in the body ({@link isInlinePicture}): every Outlook signature's logo, and every reply that quotes
 * one, used to add a chip here for a picture that was on screen above it.
 */
const attachments = computed(() =>
    children.value.filter((child) => !text(child, "remoteUrl") && !isInlinePicture(child, props.container))
);

/**
 * The calendar pairing (§7.6): a message that is about a date offers to become one.
 *
 * The detection is the calendar plugin's (`invitation.ts`), and the offer is a bar rather than an
 * action taken quietly, because "there is a date in this mail" is a guess and "put it in my
 * calendar" is a decision. Only an `.ics` part counts — a date in the prose is not looked for.
 */
const detected = ref<DetectedEvent | undefined>();
const added = ref<string | undefined>();
const adding = ref(false);

/**
 * When the invitation *is* an event that exists here, the mail shows the event itself.
 *
 * A message offering "Add to calendar" for an appointment already in your calendar — the copy in
 * `Sent` of an invitation you sent an hour ago — offers to make a second one. The calendar answers
 * which case this is (`readInvitation` returns the container when its `UID` names one you may read),
 * and the real thing is mounted through `ctx.ui.embed`, live, so a meeting that moves is not a stale
 * sentence in a mailbox.
 */
/** What turns a link to a container in this instance into that container. See `nodes.ts`. */
// `within` this mail, because a thread draws several and a picture in one is filed under that one.
const embed = (containerId: string, element: HTMLElement, options?: { mode?: RenderMode; readonly?: boolean }) =>
    props.ctx.ui.embed(containerId, element, { ...options, within: props.container.id });

const eventHolder = ref<HTMLElement>();
let disposeEvent: (() => void) | undefined;

async function drawEvent(containerId: string | undefined): Promise<void> {
    disposeEvent?.();
    disposeEvent = undefined;
    await nextTick();
    // The body may already carry a link to it, which the *markdown* renderer draws as the event — an
    // invitation written before ADR 0025 has one — and drawing it again would be the same appointment
    // twice in one mail. Only when the markdown is what is on screen, though: a mail with HTML is
    // shown as its HTML (`MailHtmlView`), where a link is a link, so deferring to a renderer that is
    // not running left the event drawn by nobody. `htmlBlobId` and not `html`, because which of the
    // two will be shown is known from the container's config and the markup is a fetch away.
    const drawnByTheRenderer = !htmlBlobId.value && body.value.includes(`/c/${containerId}`);
    if (!containerId || !eventHolder.value || drawnByTheRenderer) {
        return;
    }
    try {
        disposeEvent = await props.ctx.ui.embed(containerId, eventHolder.value, { mode: "embed", readonly: true });
        // The event may be gone — an invitation outlives the appointment it was about. The offer bar
        // underneath is the better answer then, so this drops the shell's placeholder rather than
        // leaving an empty card above it. See `UiApi.embed`.
        if (eventHolder.value.dataset.noteEmbedState === "unavailable") {
            disposeEvent();
            disposeEvent = undefined;
        }
    } catch (error) {
        // The offer bar is still there underneath; an embed that will not mount is not a reason to
        // tell somebody nothing about a date in their mail.
        props.ctx.log.debug("could not draw the invitation as an event", { error: String(error) });
    }
}

watch(
    () => detected.value?.containerId,
    (containerId) => void drawEvent(containerId)
);
onBeforeUnmount(() => disposeEvent?.());

async function detect(): Promise<void> {
    detected.value = undefined;
    added.value = undefined;
    recorded.value = "";
    const found = await detectEvent(props.ctx, props.container, children.value);
    detected.value = found;
    if (found) {
        // A reply or a cancellation is recorded rather than offered (ADR 0029): it is a statement the
        // sender is entitled to make about an event that already exists here, not a guess about a
        // date. Nothing happens for an ordinary invitation.
        recorded.value = (await applyResponse(props.ctx, found)) ?? "";
    }
}

/** What was written down because this message said it — one sentence, or nothing. */
const recorded = ref("");
/** A reply or a cancellation is not something to be offered a calendar button for. */
const isResponse = computed(() => detected.value?.method === "REPLY" || detected.value?.method === "CANCEL");

async function onAddToCalendar(): Promise<void> {
    if (!detected.value || adding.value) {
        return;
    }
    adding.value = true;
    try {
        added.value = await addToCalendar(props.ctx, props.container, detected.value);
        if (added.value) {
            props.ctx.ui.toast("Added to the calendar", { kind: "success", description: detected.value.label });
        }
    } finally {
        adding.value = false;
    }
}

/**
 * An invitation attachment is not listed among the files: it is the thing the bar above is about, and
 * a reader who has been offered "Projektbesprechung, Thursday" has no use for `invite.ics` as well.
 */
const invitations = computed(() => new Set(invitationAttachments(children.value).map((child) => child.id)));

/**
 * An attachment that is the **export of something in here**, drawn as that thing (§7.7).
 *
 * A table or a diagram written into a mail leaves as a rendered file, because SMTP has nowhere to put
 * a container. The copy in `Sent` should still hold the real one — and it can, without a word about it
 * in the message: what came back is byte-for-byte what went out, so it is the same blob, and the blob
 * still carries the `export` reference the render wrote (`exportSources`). No link to this instance
 * travels to the recipient, and nothing depends on the mail client leaving the body alone.
 */
const sources = ref<Map<string, string>>(new Map());

async function load(): Promise<void> {
    loading.value = true;
    try {
        const [handle, page] = await Promise.all([
            props.ctx.document(props.container.id),
            // From this machine where it holds the listing (ADR 0135): without that the body — already
            // on disk — waited on the network for a listing that is nearly always "no files".
            props.ctx.containers.children(props.container.id, { limit: 50 })
        ]);
        await handle.ready;
        if (unmounted) {
            // A subscription taken after unmount would never be dropped.
            return;
        }
        const content = handle.doc.getText(CONTENT);
        body.value = content.toString();
        // Followed, not copied. The mirror creates the message and writes its body as two steps, and
        // the thread opens a new unseen mail on the *create* — so this can read the document before
        // the words are in it. The write that fills it is a document update, not a change to any
        // container, so nothing else would tell this component, and a plain-text mail with no HTML and
        // no files stayed blank until it was opened again. A `load()` from the children listener
        // re-subscribes, so drop the previous one first.
        unfollow?.();
        unfollow = handle.doc.subscribe(() => {
            body.value = content.toString();
        });
        // Files only. A message is a `document@1` container, so the document projection creates a
        // `document.section` child per heading in its body (ADR 0011) — and a newsletter with an
        // `<h1>` in it was listing "Three things happened this week" as an attachment.
        children.value = page.items.filter((child) => child.type === "file");
    } finally {
        loading.value = false;
    }
    // After the body and the files, because it needs both. Not awaited by `load`'s callers: a
    // capability call into another plugin must not be what a message waits for to appear.
    void detect();
    void exportSources(
        props.ctx,
        children.value.map((file) => ({ id: file.id, blobId: text(file, "blobId") }))
    ).then((found) => {
        // A file is not an export of itself — see the same filter in RocketChat's `MessageBody.vue`.
        const own = new Set(children.value.map((file) => file.id));
        sources.value = new Map([...found].filter(([, sourceId]) => !own.has(sourceId)));
    });
}

/**
 * Unhooked when *this* component goes, not when the container instance does: a thread collapses and
 * re-expands its messages as they are read, and `ctx.onDispose` would keep one subscription per
 * expansion for as long as the thread is open.
 */
let unsubscribe: (() => void) | undefined;
/** The body document's subscription, which follows the same rule. See `load`. */
let unfollow: (() => void) | undefined;
let unmounted = false;

onMounted(() => {
    void load();
    // Loading a mail's images creates file containers under it. Without this the pictures appear only
    // on the next visit, because the frame is told about them through this list.
    unsubscribe = props.ctx.containers.onChanged((event) => {
        // Files and sections under this mail, not the text of one: the body is followed live above,
        // and a heading's section being retyped is no reason to open the document again (ADR 0135).
        if (event.parentId === props.container.id && event.change !== "content") {
            void load();
        }
    });
});

onBeforeUnmount(() => {
    unmounted = true;
    unsubscribe?.();
    unfollow?.();
    unfollow = undefined;
});

/**
 * The sender's HTML, read as bytes rather than pointed at.
 *
 * `blobs.bytes` and not `contentUrl`, because the markup has to be *parsed* before it is rendered —
 * that is where the images are held back — and because the frame it ends up in is allowed to load
 * nothing but `data:` and could not fetch a URL of ours anyway.
 */
watch(
    htmlBlobId,
    async (blobId) => {
        html.value = "";
        htmlFailure.value = "";
        if (!blobId) {
            return;
        }
        try {
            const bytes = await props.ctx.blobs.bytes(blobId, props.container.id);
            html.value = new TextDecoder().decode(bytes);
        } catch (error) {
            // A mail whose HTML cannot be read is a mail that reads as text. Worth saying once, quietly,
            // rather than replacing the message with an error: the words are all still there.
            htmlFailure.value = error instanceof Error ? error.message : "The original could not be read.";
        }
    },
    { immediate: true }
);
</script>

<template>
    <div class="p-0">
        <!--
            `htmlBlobId` and not `html`: whether this mail has an original is known from its config,
            synchronously, while the markup itself takes a fetch to arrive. Rendering the markdown in
            the meantime drew the mail twice — and because a converted body still names the sender's
            image URLs, the first of those two drew them from *this page*, where the platform's CSP
            refused them one console error at a time.
        -->
        <p v-if="loading" class="px-[0.1rem] py-2 text-muted-foreground select-none">Loading…</p>
        <MailHtmlView
            v-else-if="html"
            ref="htmlEl"
            :ctx="ctx"
            :source="html"
            :container-id="container.id"
            :attachments="children"
            :light="light"
        />
        <p v-else-if="htmlBlobId && !htmlFailure" class="px-[0.1rem] py-2 text-muted-foreground select-none">
            Loading…
        </p>
        <template v-else>
            <MarkdownView :source="split.said" :embed="embed" />
            <!-- The ellipsis every mail client draws for this, and the same one the framed mail draws
                 inside its own document (`lib/html.ts`). Between the two halves, because that is where
                 the conversation starts. -->
            <button
                v-if="split.quoted"
                type="button"
                class="my-1 cursor-pointer rounded-full border border-border bg-muted px-2 text-[0.875rem] leading-[1.35] tracking-[0.1em] text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring"
                :aria-expanded="quotedShown"
                :aria-label="quotedShown ? 'Hide the quoted messages' : 'Show the quoted messages'"
                :data-tip="quotedShown ? 'Hide the quoted messages' : 'Show the quoted messages'"
                data-testid="mail-quoted-toggle"
                @click="quotedShown = !quotedShown"
            >
                •••
            </button>
            <MarkdownView v-if="split.quoted && quotedShown" :source="split.quoted" :embed="embed" />
        </template>

        <p v-if="htmlFailure" class="px-[0.1rem] py-2 text-muted-foreground">{{ htmlFailure }}</p>

        <!-- What was embedded when this was written, still embedded. The recipient got the rendered
             file; here it is the container it was rendered from. -->
        <EmbedHost
            v-for="[fileId, sourceId] in sources"
            :key="fileId"
            class="mt-3"
            :container-id="sourceId"
            mode="embed"
            :render="embed"
        />

        <!-- The invitation as the event itself, when it is one this instance has. Mounted through
             the shell, so this file knows that events exist and nothing about how one is drawn. -->
        <div
            v-show="detected?.containerId"
            ref="eventHolder"
            class="mt-3 max-w-full overflow-hidden rounded-md border border-border data-[note-embed-size=natural]:w-fit"
        ></div>

        <!-- What this message changed, when it was an answer to one of ours or a cancellation of one
             we are going to. Written down already; this is the report, not an offer. -->
        <p
            v-if="recorded"
            class="mt-3 rounded-md border border-border bg-[color-mix(in_oklch,var(--muted)_60%,transparent)] px-3 py-2 text-[0.8125rem]"
        >
            {{ recorded }}
        </p>

        <!-- The offer, for a date this product does not already have: an invitation from somebody
             else's client. Absent entirely with no calendar plugin. -->
        <div
            v-if="detected && !detected.containerId && !isResponse"
            class="mt-3 flex items-center justify-between gap-3 rounded-md border border-border bg-[color-mix(in_oklch,var(--muted)_60%,transparent)] px-3 py-2"
        >
            <div class="[&_p]:m-0">
                <p class="text-[0.875rem] font-medium">{{ detected.title }}</p>
                <p class="text-[0.8125rem] text-muted-foreground">
                    {{ detected.label }}
                </p>
            </div>
            <Button v-if="!added" variant="outline" size="sm" type="button" :disabled="adding" @click="onAddToCalendar">
                {{ adding ? "Adding…" : "Add to calendar" }}
            </Button>
            <Button v-else variant="outline" size="sm" type="button" @click="ctx.ui.open(added!)"
                >Open the event</Button
            >
        </div>

        <!--
            Draggable, like every card in this product (ADR 0012). An attachment is a container, and a
            container you cannot pick up is the one place in the platform where that stops being true —
            filing an invoice by dragging it into a directory is the whole reason a mail's files are
            containers rather than bytes on a message.
        -->
        <ul
            v-if="attachments.filter((file) => !invitations.has(file.id) && !sources.has(file.id)).length > 0"
            class="mt-3 flex list-none flex-wrap gap-[0.4rem] border-t border-border pt-3"
        >
            <li
                v-for="attachment in attachments.filter((file) => !invitations.has(file.id) && !sources.has(file.id))"
                :key="attachment.id"
            >
                <button
                    class="cursor-pointer rounded-full border border-border bg-background px-[0.6rem] py-1 text-[0.8125rem] hover:bg-accent hover:text-accent-foreground"
                    type="button"
                    draggable="true"
                    @click="ctx.ui.open(attachment.id, { exact: true })"
                    @dragstart="startMailDrag($event, attachment.id, attachment.title)"
                >
                    {{ attachment.title }}
                </button>
            </li>
        </ul>
    </div>
</template>
