<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { useDropHighlight } from "@note/ui/lib/drop-highlight";
import AddressField, { type AddressSuggestion } from "./AddressField.vue";
import { addressBook, searchBook, suggestionCount } from "../lib/address-book";
import { ancestorOfType, draftConfig, readDraft } from "../lib/draft";
import { quotedTrail } from "../lib/trail";
import { parseAddresses } from "../lib/compose";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import {
    CONTENT,
    NoteEditor,
    appendEmbed,
    blockSource,
    containerCommands,
    containerDrop,
    containerFromDrag,
    exportEmbeds,
    isContainerDrag,
    isFileDrag,
    tableCommand,
    tableImport,
    takeFilesAtEnd
} from "@note/editor-document";
import type { DocumentHandle } from "@note/plugin-api";
import type { RenderMode } from "@note/protocol";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";

/**
 * An unsent mail — the composer, and the view of a `mail-draft` container.
 *
 * One component for both, because they are the same thing: the draft under a conversation is drawn
 * inside the thread, and the same draft opened from the tree is drawn on its own. Nothing here reads
 * `ctx.containerId` for the body; it takes the draft as a prop, and the type's own view passes the
 * container it is.
 *
 * **The body is the document editor over the draft's own CRDT.** Not a `v-model` string this time,
 * which is what it was for as long as a draft was view state — so the reply is synchronised, survives
 * the tab, and above all can hold a **container**: `/embed`, `/reference` and a drop from the sidebar
 * all work here exactly as they do on a page, because they are the editor's and not the document
 * plugin's (`editor/containers.ts`).
 *
 * **What a mail can show is written in; what it cannot is exported rather than dropped.** A table is a
 * `<table>` and a picture an `<img>`, so those types write themselves into the HTML body where they
 * stood, and nothing is rendered for them (ADR 0025). Any other embed is not text; on the way out the
 * platform exports it and it is attached, leaving nothing in the body. What comes out is
 * the record of what was sent — and it is the container type's own best answer rather than a picture,
 * because this composer accepts every MIME type: an event leaves as an appointment, a file as itself,
 * a page as a print. The ⋯ menu on any card overrides that per embed, while it is still a draft.
 *
 * **Sending is a platform action.** The button calls this plugin's service through the platform,
 * which checks that this user may edit the account first. There is no path to it from the agent: the
 * limit is that the agent may draft and may never send, and it is kept by there being no send tool at
 * all — the agent can make one of these containers and fill it in, and that is the whole of what it
 * can do.
 */
/**
 * What a mail carries, and it is everything: an event leaves as an appointment, a file as itself, a
 * page as a print. Named once and used twice — by the send, and by the ⋯ menu on each card, which
 * must offer exactly the formats the send would actually pick between.
 */
const ACCEPTS = ["*/*"];

const props = defineProps<{
    ctx: ContainerContext;
    /** The draft container. Its own view passes `ctx.container.value`; a thread passes its child. */
    draft: Container;
    /**
     * Whether to put the caret in the body as soon as it is ready.
     *
     * Set by both hosts for a draft that was *just started* (`justStarted`) — pressing Reply or New
     * message is somebody saying they want to write, and a composer that appears with the focus still
     * on the button they pressed makes them click a second time to begin. Not set for a draft they
     * came back to: opening a conversation to read it, or a draft from the tree to see what is in it,
     * must not hijack the keyboard.
     */
    autofocus?: boolean;
    /**
     * Whether this draft **is** the pane rather than a bar under a conversation.
     *
     * A reply belongs on the floor of the thread it answers, sized by what has been written. A new
     * mail has no thread: the same layout left it pinned to the bottom of an empty pane with a writing
     * box a sixth of the window tall. Set by `MailDraftView`, which is the one host with nothing above
     * it — and only in `full` mode, because an embed's height belongs to whoever embedded it.
     */
    fill?: boolean;
    /**
     * Where to take the reader once the mail has gone, if the host has somewhere in mind.
     *
     * **A prop and not an event, and that is the whole point of it.** Sending ends by deleting the
     * draft; the shell drops a deleted container, and a composer drawn in a folder's reading pane is
     * embedded, so the list disposes the whole mounted app the moment that news arrives. Everything
     * after the `await` below therefore runs inside a component tree that no longer exists — which the
     * shell's own APIs survive (the toast still appears) and Vue's `emit` does not: the listener went
     * with the tree, and `@sent` was delivered to nobody. It was silent, and it looked exactly like a
     * destination that had failed to resolve.
     *
     * A function passed down is held by `props`, which the running `send()` closes over, so calling it
     * is not a message to a parent but a call this component makes. {@link emit} still fires for the
     * hosts that are only *told* — a conversation reloading itself is still mounted to hear it.
     */
    afterSend?: () => void | Promise<void>;
}>();

/**
 * The draft has left, one way or the other, and the host has to stop drawing it.
 *
 * Discarding used to be able to take the *conversation* with it — a thread that existed only because
 * somebody had started a reply was un-made when the reply went — and the event carried the mail to go
 * to instead. Since ADR 0027 a conversation of one message is what a mail is, so throwing away a
 * reply leaves the thread exactly where it was and there is nowhere else to be.
 */
const emit = defineEmits<{ sent: []; discarded: [] }>();

const handle = shallowRef<DocumentHandle>();
/** Stops listening to the body for edits to save to the server (ADR 0164). */
let stopWatching: (() => void) | undefined;

/** Bumped to remount the editor when the text is changed underneath it; see {@link accept}. */
const editorKey = ref(0);
const fields = ref(readDraft(props.draft));
/**
 * A mail the desktop app holds is not sent a second time from here while it may still go on its own.
 * Online again with the mark still on, the queue has had its chance — refused, or the outbox cleared —
 * and Send is offered again rather than leaving the mail locked.
 */
const stillQueued = computed(() => fields.value.queuedAt !== null && props.ctx.core.reachability.value !== "online");
/** Preparing the mail and handing it over — this window's part of sending, which is short. */
const sending = ref(false);
const progress = ref("");
const failure = ref("");
/**
 * Handed over, and the service has not said otherwise yet: the answer to `send` arrives before the
 * draft's own change does, and the box must not offer Send again in between.
 */
const handedOver = ref(false);
/** The request a failure shown before the hand-over was about, so its echo is not read as the new one's. */
let staleRequest: string | undefined;
/**
 * **The service has the mail** (`service/courier.ts`): it is sending it, waiting to try again, or has
 * sent it and is about to delete the draft. Nothing here is edited then — what goes is what was
 * handed over, and a header written now would be written over the service's record of the send.
 */
const onItsWay = computed(() => {
    const sending = fields.value.sending;
    const fresh = sending?.state === "failed" && sending.at !== staleRequest;
    return sending?.state === "sending" || sending?.state === "sent" || (handedOver.value && !fresh);
});
const canEdit = computed(() => props.ctx.permission.value !== "view" && !onItsWay.value);
/** A failure the service is going to try again after. */
const retrying = computed(() =>
    fields.value.sending?.state === "sending" && fields.value.sending.retryAt ? fields.value.sending : null
);
/** What the service said when it gave up, for the line above the headers. */
const refused = computed(() =>
    fields.value.sending?.state === "failed" && !onItsWay.value
        ? `Not sent: ${fields.value.sending.error ?? "it could not go."}`
        : ""
);
const stopping = ref(false);

/** When the next attempt is, as a time of day: "trying again at 14:05". */
function clock(iso: string): string {
    const at = new Date(iso);
    return Number.isNaN(at.getTime()) ? "" : at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Takes a mail the service is waiting to try again back, so it can be changed or thrown away. */
async function stopSending(): Promise<void> {
    stopping.value = true;
    try {
        const answer = (await props.ctx.rpc({ containerId: props.draft.id, action: "cancelSend" })) as {
            cancelled?: boolean;
        } | null;
        if (answer?.cancelled === false) {
            props.ctx.ui.toast("It is being sent right now", {
                kind: "info",
                description: "An attempt is under way. If it does not get through, Stop works until the next one."
            });
            return;
        }
        handedOver.value = false;
        fields.value = { ...fields.value, sending: null };
    } catch (error) {
        props.ctx.ui.toast("Could not stop it", {
            kind: "error",
            description: error instanceof Error ? error.message : String(error)
        });
    } finally {
        stopping.value = false;
    }
}

/** Comma-separated, because that is how a person types recipients and how they read them back. */
const toField = ref(fields.value.to.join(", "));
const ccField = ref(fields.value.cc.join(", "));
const subjectField = ref(fields.value.subject);
const showCc = ref(fields.value.cc.length > 0);

// `within` the draft: a picture pasted into a reply is filed under it, and the page around it is the
// conversation — so without this it wore the file's card, caption and path (ADR 0011).
const embed = (containerId: string, element: HTMLElement, options?: { mode?: RenderMode; readonly?: boolean }) =>
    props.ctx.ui.embed(containerId, element, { ...options, within: props.draft.id });

/**
 * The editor's container gestures, aimed at the **draft** rather than at `ctx`.
 *
 * A reply is drawn inside the conversation it belongs to, so the context this component is handed is
 * the thread's: left alone, a table made with `/table` would become a child of the conversation and
 * outlive the mail it was written for. Everything a container gesture needs to know about "here" is
 * the draft, which is why it is passed to all three (`editor/containers.ts`).
 */
const here = { containerId: props.draft.id };
const commands = [tableCommand(props.ctx, here), ...containerCommands(props.ctx, here)];
// `sections: false`: the grips are here to move a paragraph or a table around inside the reply, not
// to drag a heading of an unsent mail into somebody's sidebar.
// `tableImport`: a markdown table pasted into a reply becomes a table container, as it does on a page.
const extensions = [
    containerDrop(props.ctx, here),
    blockSource(props.ctx, { ...here, sections: false }),
    tableImport(props.ctx, here)
];

/**
 * The shell floats the agent's button over the bottom right corner of the pane, which is where Send
 * is. Reserving this box moves the button above it (ADR 0016) — and only as far as this box actually
 * reaches, so in a wide pane the corner beside a narrow composer stays the shell's.
 */
const box = useTemplateRef<HTMLElement>("box");
const editor = useTemplateRef<{ focus: () => void; view: () => Parameters<typeof takeFilesAtEnd>[2] | undefined }>(
    "editor"
);

// No grip on a reply: it grows with its text and shrinks with it, and nothing else sizes it. A
// draggable top edge was removed on 2026-09-13 for the reason given in the chat composer.
let release: (() => void) | undefined;
onMounted(() => {
    if (box.value) {
        release = props.ctx.ui.reserve(box.value);
    }
});
onBeforeUnmount(() => release?.());

/**
 * Where the server's copy of this draft is, as the service last reported it.
 *
 * Kept here because the container is not a reliable place to read it back from between a save and
 * the push that carries it — see {@link writeHeaders}. Cleared with the draft, so a composer that is
 * pointed at another one does not carry the last one's pointer into it.
 */
let upstream: Record<string, unknown> = {};
/** The account this draft is filed under, looked up on the first suggestion asked for; see {@link suggest}. */
let account: Promise<Container | undefined> | undefined;

watch(
    () => props.draft.id,
    async (id) => {
        upstream = {};
        account = undefined;
        fields.value = readDraft(props.draft);
        toField.value = fields.value.to.join(", ");
        ccField.value = fields.value.cc.join(", ");
        subjectField.value = fields.value.subject;
        showCc.value = fields.value.cc.length > 0;
        // The address book, fetched while the person is still deciding what to write, so the first
        // letter typed into To is answered from the window rather than from a round trip.
        void suggest("").catch(() => undefined);
        const opened = await props.ctx.document(id);
        await opened.ready;
        handle.value = opened;
        stopWatching?.();
        // An edit made here is what the server's copy has to catch up with. One that arrived from
        // elsewhere came from a copy that already has it.
        stopWatching = opened.doc.subscribe((batch: { by: string }) => {
            if (batch.by === "local") {
                schedulePush();
            }
        });
        if (props.autofocus) {
            // After the `v-if` above has actually built the editor: the exposed `focus` is
            // CodeMirror's, and there is no view to give the caret to until it exists.
            await nextTick();
            editor.value?.focus();
        }
    },
    { immediate: true }
);

/**
 * The headers as somebody else wrote them — the agent adding a Cc, another window, the service.
 *
 * The fields above are seeded once per draft, so without this an open composer went on showing the
 * recipients it was opened with until it was closed and opened again, and the next keystroke here
 * wrote them back over the change. Each field is replaced only when what it *means* differs from
 * what arrived: the echo of our own save is the same list of addresses, and re-drawing it would take
 * the trailing `, ` off somebody who is halfway through typing the next one. Nothing is taken while an
 * edit here is still waiting to be saved; that edit is newer, and it is about to be written.
 *
 * Nor is the echo of an **earlier** save of ours ({@link ownHeaders}). On a slow line the echo of the
 * save before last can arrive after the last one has gone out, and it put the field back the way it
 * was two saves ago — the address just typed vanished from the line, and the next keystroke saved
 * the line without it.
 */
watch(
    () => [props.draft.config, props.draft.title] as const,
    () => {
        if (headersPending) {
            return;
        }
        const incoming = readDraft(props.draft);
        if (ownHeaders.includes(headersKey(incoming))) {
            fields.value = { ...incoming, to: fields.value.to, cc: fields.value.cc, subject: fields.value.subject };
        } else {
            takeHeaders(incoming);
            fields.value = incoming;
        }
        if (incoming.sending?.state === "failed" && incoming.sending.at !== staleRequest) {
            handedOver.value = false;
        }
    }
);

/** Somebody else's headers into the fields, each only where what it means has changed. */
function takeHeaders(incoming: { to: string[]; cc: string[]; subject: string }): void {
    if (!sameList(parseAddresses(toField.value), incoming.to)) {
        toField.value = incoming.to.join(", ");
    }
    if (!sameList(parseAddresses(ccField.value), incoming.cc)) {
        ccField.value = incoming.cc.join(", ");
        showCc.value ||= incoming.cc.length > 0;
    }
    if (subjectField.value !== incoming.subject) {
        subjectField.value = incoming.subject;
    }
}

function sameList(left: string[], right: string[]): boolean {
    return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

/**
 * Who the To and Cc lines offer: the people this draft's own account has corresponded with.
 *
 * That account and nobody else's, because the mail leaves from it — offering the work mailbox's
 * correspondents in a private draft is how a mail goes to the wrong Anna. The account is looked up
 * once, on the first letter typed, and a draft outside any account (one the agent filed oddly)
 * simply offers nothing.
 *
 * **The book is fetched once and searched here** ({@link addressBook}), rather than asked for again on
 * every letter: a suggestion has to keep up with typing, which a round trip per keystroke on a phone
 * does not, and the whole book is a few kilobytes. The service is asked with the query only when the
 * book it sent was cut short and does not have enough here.
 */
async function suggest(query: string): Promise<AddressSuggestion[]> {
    // Never fires: the walk answers `undefined` for a parent it cannot read, and offers nothing then.
    account ??= ancestorOfType(props.ctx, props.draft, "mail-account").catch(() => undefined);
    const found = await account;
    if (!found) {
        return [];
    }
    const book = await addressBook(props.ctx, found.id);
    const matches = searchBook(book.entries, query, suggestionCount);
    if (matches.length >= suggestionCount || !book.capped) {
        return matches;
    }
    const answer = (await props.ctx.rpc({
        containerId: found.id,
        action: "contacts",
        payload: { query, limit: suggestionCount },
        permission: "view"
    })) as { contacts?: AddressSuggestion[] } | undefined;
    return answer?.contacts ?? matches;
}

// --- the headers, which are configuration and are written as they are typed ------------------------

let timer: ReturnType<typeof setTimeout> | undefined;
let headersPending = false;
/** The headers this window wrote, most recent last: what arrives equal to one of them is our own echo. */
const ownHeaders: string[] = [];

function headersKey(headers: { to: string[]; cc: string[]; subject: string }): string {
    return JSON.stringify([headers.to, headers.cc, headers.subject]);
}
/**
 * Sent or thrown away. Nothing is written after that: the platform takes an update to a container in
 * the trash, so a header save still pending — or the flush on the way out — would write a deleted
 * draft, and every window with it open would redraw for a mail that no longer exists.
 */
let gone = false;

function scheduleHeaders(): void {
    if (!canEdit.value || gone) {
        return;
    }
    clearTimeout(timer);
    headersPending = true;
    timer = setTimeout(() => void writeHeaders(), 500);
    schedulePush();
}

async function writeHeaders(): Promise<void> {
    headersPending = false;
    if (gone) {
        return;
    }
    fields.value = {
        ...fields.value,
        to: parseAddresses(toField.value),
        cc: parseAddresses(ccField.value),
        subject: subjectField.value
    };
    ownHeaders.push(headersKey(fields.value));
    ownHeaders.splice(0, ownHeaders.length - 8);
    try {
        // Merged into what is stored rather than written over it: the service keeps where the server's
        // copy of this draft is on the same config (ADR 0164), and these fields know nothing about it.
        //
        // **And then the pointer again, on top.** `containers.get` answers out of the shell's own
        // store (ADR 0135), which the push carrying the service's write has not necessarily reached —
        // so merging onto it can put a row back the way it was *before* the draft was saved upstream,
        // taking `messageId` and `upstream` off the container. Sending then had nothing to name the
        // copy in the drafts mailbox by, and left it there for ever. What `push` was told is kept
        // here and wins over what the store says.
        const stored = await props.ctx.containers.get(props.draft.id).catch(() => props.draft);
        await props.ctx.containers.update(props.draft.id, {
            // The subject is the container's title as well: it is what the tree, the folder listing
            // and search all show, and a draft called "Untitled" among five replies is unfindable.
            title: subjectField.value.trim() || "Draft",
            config: { ...(stored.config ?? {}), ...draftConfig(fields.value), ...upstream }
        });
    } catch (error) {
        props.ctx.log.warn("could not save the draft's headers", { error: String(error) });
    }
}

/**
 * Going away: what is pending is written now rather than when its timer would have fired.
 *
 * On unmount **and** on the view's disposal. A reply is drawn inside its conversation, whose context
 * outlives the composer — collapsed to a row, sent, or discarded — so the context's disposal alone
 * left the timers of every composer that had been closed running, and piled one hook per composer onto
 * the conversation. Whichever of the two comes first does the flush.
 */
let flushed = false;
function flush(): void {
    if (flushed) {
        return;
    }
    flushed = true;
    clearTimeout(timer);
    clearTimeout(pushTimer);
    stopWatching?.();
    if (canEdit.value && !gone) {
        // The headers first, then the server's copy with them in it. Only what is pending: a draft
        // opened, read and closed has nothing to write, and a write would move it up the list.
        void (headersPending ? writeHeaders() : Promise.resolve()).then(() => (dirty ? push() : undefined));
    }
}
onBeforeUnmount(flush);
props.ctx.onDispose(flush);

// --- the server's copy, which every other mail client shows (ADR 0164) ------------------------------

let pushTimer: ReturnType<typeof setTimeout> | undefined;
let dirty = false;

/** A few seconds after the typing stops: a save per keystroke would be an upload per keystroke. */
function schedulePush(): void {
    if (!canEdit.value || gone) {
        return;
    }
    dirty = true;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => void push(), 3000);
}

async function push(): Promise<void> {
    if (!dirty || sending.value || gone) {
        return;
    }
    dirty = false;
    if (headersPending) {
        clearTimeout(timer);
        await writeHeaders();
    }
    try {
        const account = await ancestorOfType(props.ctx, props.draft, "mail-account");
        if (account) {
            const saved = (await props.ctx.rpc({
                containerId: account.id,
                action: "saveDraft",
                payload: { draftId: props.draft.id, markdown: body(), fromName: props.ctx.platform.user.displayName }
            })) as { messageId?: unknown; upstream?: unknown } | undefined;
            if (typeof saved?.messageId === "string") {
                upstream = { messageId: saved.messageId, upstream: saved.upstream ?? null };
            }
        }
    } catch (error) {
        // The draft is safe here either way; what is missing is the copy other clients show.
        props.ctx.log.warn("could not save the draft to the server", { error: String(error) });
    }
}

// --- sending ---------------------------------------------------------------------------------------

/** The markdown in the draft, read from the CRDT rather than kept beside it. */
function body(): string {
    return handle.value ? handle.value.doc.getText(CONTENT).toString() : "";
}

/**
 * A container dropped **anywhere on the mail being written**, not only inside the text.
 *
 * The editor takes its own drops at the point they land, which is the better gesture when the pointer
 * is over the text. Everywhere else on the composer — the header fields, the margin, the strip with
 * Send in it — is still plainly part of "this mail", and a drag that ends there used to be refused
 * with no explanation. It goes to the end, which is where the next thing typed would go.
 */
/** The draft, outlined while a drop would land in it, as every surface that takes one is (2026-11-27). */
const draftPane = useTemplateRef<HTMLElement>("draftPane");
const draftDrop = useDropHighlight(draftPane);

function overDrop(event: DragEvent): void {
    // The editor is inside this element and takes its own drops, which is the better gesture over the
    // text. `take` stands back for it, which is what keeps one drop one embed rather than two.
    const files = isFileDrag(event);
    draftDrop.take(
        event,
        (files || isContainerDrag(event)) && canEdit.value,
        !files && event.shiftKey ? "link" : "copy"
    );
}

async function onDrop(event: DragEvent): Promise<void> {
    // Files from the desktop, onto the headers or the margin: attached the way a drop on the text
    // attaches them, at the end.
    const view = editor.value?.view();
    if (!event.defaultPrevented && canEdit.value && view && isFileDrag(event)) {
        const files = [...(event.dataTransfer?.files ?? [])];
        event.preventDefault();
        takeFilesAtEnd(props.ctx, props.draft.id, view, files);
        return;
    }
    const dropped = containerFromDrag(event);
    if (event.defaultPrevented || !dropped || !canEdit.value) {
        return;
    }
    event.preventDefault();
    await accept(dropped.containerId, dropped.mode);
}

/** The same insertion, reachable from the thread around this composer. */
async function accept(containerId: string, mode: "embed" | "link"): Promise<void> {
    const opened = handle.value;
    if (!opened || !canEdit.value) {
        return;
    }
    await appendEmbed(props.ctx, opened, props.draft.id, containerId, mode);
    // **Rebuilt from the document.** A splice made by this peer is one the editor's binding takes for
    // its own and does not apply back, so the embed landed in the stored draft and the box on screen
    // went on showing its placeholder — measured on a drop onto the conversation: the draft held
    // `!embed[…]{mode=embed}` while the composer read "Write a reply". The chat composer carries the
    // same note against the same binding. Cheap, and the document is the source of truth either way.
    editorKey.value += 1;
    await nextTick();
    editor.value?.focus();
}

defineExpose({ accept });

async function send(): Promise<void> {
    if (sending.value || !canEdit.value) {
        return;
    }
    await writeHeaders();
    const to = parseAddresses(toField.value);
    if (to.length === 0) {
        failure.value = "This needs somebody to send it to.";
        return;
    }
    const markdown = body();
    // A forward with nothing typed above it is a whole mail: what it forwards is its content.
    if (!markdown.trim() && !(fields.value.mode === "forward" && fields.value.quoteOnSend)) {
        failure.value = "There is nothing in this one yet.";
        return;
    }

    sending.value = true;
    failure.value = "";
    try {
        const account = await ancestorOfType(props.ctx, props.draft, "mail-account");
        if (!account) {
            throw new Error("This draft is not inside a mail account");
        }

        const answer = await requestSend(account.id, to, markdown);
        if (answer?.accepted) {
            await handedOverToService();
            return;
        }
        if (answer?.queued) {
            await queuedForLater();
            return;
        }
        await sentNow(answer);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        sending.value = false;
        progress.value = "";
    }
}

/** What the account's `send` action answers. */
type SendAnswer = { queued?: boolean; draftRemoved?: boolean; accepted?: boolean; already?: boolean } | null;

/**
 * Builds the mail — the quoted trail, the exported embeds, the HTML — and hands it to the account's
 * `send` action.
 */
async function requestSend(accountId: string, to: string[], markdown: string): Promise<SendAnswer> {
    // What this mail answers or forwards goes under it here, at the send, so the box above stays
    // what was typed (`trail.ts`).
    const trail = await quotedTrail(props.ctx, fields.value, props.draft.id);

    // Every embedded container becomes a file on the way out, stored under the draft — which is
    // where it belongs and, more to the point, a container this plugin's service may read: the
    // send handler is given ids and fetches the bytes server-side rather than making this browser
    // upload a forwarded attachment twice (ADR 0010).
    // A table or a picture is written into the body where it stands, which needs no export at all;
    // everything else is exported and attached (ADR 0025).
    const outbound = await exportEmbeds(props.ctx, markdown, {
        storeIn: props.draft.id,
        accepts: ACCEPTS,
        asFiles: true,
        inline: true,
        onProgress: (label) => (progress.value = `Preparing ${label}…`)
    });
    const attached = outbound.attachments.filter((attachment) => !attachment.cid);
    progress.value = attached.length > 0 ? "Sending with attachments…" : "Sending…";

    // After a blank line, because a `---` directly under a line of text makes that line a heading.
    const text = trail ? `${outbound.text}\n${trail.markdown}`.trim() : outbound.text;
    // The export always draws the HTML when asked to `inline`; were it ever not to, the service
    // draws it from the markdown, which an empty string here would stop it doing.
    const html = outbound.html === undefined ? undefined : `${outbound.html}${trail?.html ?? ""}`;
    // A picture the quote shows is a part of the body, not an attachment — and a forward lists
    // the original's files, those pictures among them, so each is sent once, inline.
    const quotedParts = new Set(trail?.inline.map((part) => part.id));
    const inline = [
        ...outbound.attachments.flatMap((attachment) =>
            attachment.cid ? [{ id: attachment.containerId, cid: attachment.cid }] : []
        ),
        ...(trail?.inline ?? [])
    ];

    return (await props.ctx.rpc({
        containerId: accountId,
        action: "send",
        payload: {
            to,
            cc: parseAddresses(ccField.value),
            subject: subjectField.value,
            markdown: text,
            ...(html === undefined ? {} : await htmlPayload(html)),
            attachmentIds: [
                ...fields.value.attachmentIds.filter((id) => !quotedParts.has(id)),
                ...attached.map((attachment) => attachment.containerId)
            ],
            inline,
            // What this mail was written in, so the copy in the server's drafts mailbox goes with
            // the send rather than waiting on the deletion that follows it (ADR 0164).
            draftId: props.draft.id,
            // The `From` line's name when the account sets none: the person pressing Send.
            fromName: props.ctx.platform.user.displayName,
            // A forward starts a conversation with somebody who was not in this one, so it carries
            // no threading headers; a reply carries the id of what it answers so their client
            // groups it.
            ...(fields.value.mode === "forward"
                ? {}
                : { inReplyTo: fields.value.inReplyTo, references: fields.value.references })
        }
    })) as { queued?: boolean; draftRemoved?: boolean; accepted?: boolean; already?: boolean } | null;
}

/** The service took the send over: this window locks the box and lets go of the draft. */
async function handedOverToService(): Promise<void> {
    /*
     * **The service has it.** It sends it, tries again if the server is not there, and deletes
     * this draft once the mail has gone — with or without this window (`service/courier.ts`).
     * Nothing is pending here any more: the headers were written before the hand-over, and
     * the box is locked until the service says how it went.
     */
    staleRequest = fields.value.sending?.at;
    handedOver.value = true;
    clearTimeout(timer);
    clearTimeout(pushTimer);
    headersPending = false;
    dirty = false;
    props.ctx.ui.toast("Sending", { kind: "info" });
    await props.afterSend?.();
    emit("sent");
}

/** The desktop app's outbox holds the send: the draft stays, marked as waiting. */
async function queuedForLater(): Promise<void> {
    /*
     * **Not sent: waiting to be.** The desktop app has the mail in its outbox and will send it
     * when this machine can reach the server (ADR 0042). The draft stays, marked, until then —
     * the service deletes it once the mail has actually gone — because deleting it now was a
     * second queued call that went through even when the send was refused, and took the mail
     * with it.
     */
    forget();
    fields.value = { ...fields.value, queuedAt: new Date().toISOString() };
    await props.ctx.containers
        .update(props.draft.id, { config: { ...(props.draft.config ?? {}), ...draftConfig(fields.value) } })
        .catch((error: unknown) => {
            // The outbox holds the mail either way; only the draft's "waiting" mark is missing.
            props.ctx.log.warn("could not mark the draft as waiting to send", { error: String(error) });
        });
    props.ctx.ui.toast("Waiting to send", {
        kind: "info",
        description: "It goes when this machine can reach the server."
    });
    await props.afterSend?.();
    emit("sent");
}

/** The mail went: the draft goes too, unless the service already removed it. */
async function sentNow(answer: SendAnswer): Promise<void> {
    // Gone once it has gone. What was sent comes back through the mirror as a message in the Sent
    // folder, which is the copy that is a record; a draft left behind here would be a second one
    // that quietly stops matching it.
    forget();
    // The service deletes it with the send now, so that a send nobody is waiting for — one the
    // desktop app delivered later — does not leave its draft behind. An older service does not.
    if (!answer?.draftRemoved) {
        await props.ctx.containers.remove(props.draft.id).catch((error: unknown) => {
            // The mail has gone; a draft left behind is not a reason to say it did not.
            props.ctx.log.warn("could not remove the sent draft", { error: String(error) });
        });
    }
    props.ctx.ui.toast("Sent", { kind: "success" });
    // In that order: the reader is moved once the mail has gone and the draft with it, so nothing
    // lands on a folder that still lists what was just sent. See {@link afterSend} for why this is
    // a call rather than the event on the line below.
    await props.afterSend?.();
    emit("sent");
}

/**
 * The body's HTML, in the request when it is small and **as a stored file** when it is not.
 *
 * A quoted newsletter, or the last reply of a long Outlook thread, is hundreds of kilobytes of markup,
 * and a mail that carried its pictures as `data:` URIs is megabytes — past the megabyte one request to
 * the platform may carry, which would refuse the send outright. Stored against the draft, it is read
 * by the service the way an attachment is, so the size of what is quoted has no bearing on whether a
 * mail can go. Small mails, which are nearly all of them, still go in the request and store nothing.
 */
async function htmlPayload(html: string): Promise<{ html: string } | { htmlBlobId: string }> {
    if (html.length <= INLINE_HTML_LIMIT) {
        return { html };
    }
    const file = new File([html], "message.html", { type: "text/html" });
    const stored = await props.ctx.blobs.upload(props.draft.id, file, { role: "outbound" });
    return { htmlBlobId: stored.id };
}

/** Characters of HTML sent in the request itself. Well under the platform's 1 MiB request body. */
const INLINE_HTML_LIMIT = 256 * 1024;

/**
 * Whether there is anything here to lose: no text and nothing attached.
 *
 * The headers do not count. A reply arrives with its recipients and its `Re:` already filled in, so a
 * reply opened and abandoned asked "throw this away?" about words nobody wrote.
 */
function blank(): boolean {
    return body().trim() === "" && fields.value.attachmentIds.length === 0;
}

async function discard(): Promise<void> {
    const sure =
        blank() ||
        (await props.ctx.ui.confirm("Throw this draft away?", {
            description: "It has not been sent. This cannot be undone from here.",
            confirmLabel: "Discard"
        }));
    if (!sure) {
        return;
    }
    forget();
    try {
        await props.ctx.containers.remove(props.draft.id);
        emit("discarded");
    } catch (error) {
        gone = false;
        failure.value = error instanceof Error ? error.message : String(error);
    }
}

/** Before the delete, so a save that fires while it is on the wire does not write the draft back. */
function forget(): void {
    gone = true;
    clearTimeout(timer);
    clearTimeout(pushTimer);
    headersPending = false;
    dirty = false;
}
/**
 * What the ⋯ menu on each embedded card offers, and it is the same two facts the send negotiates
 * with: what this destination takes, and what that container can be.
 *
 * Handed to the editor rather than read by it, because the editor core has no platform handle — it is
 * used by the shell, by plugins and by the render service alike (`outbound-facet.ts`).
 */
const outbound = { accepts: ACCEPTS, formatsFor: (id: string) => props.ctx.exports.formatsFor(id) };
</script>

<template>
    <!-- The reservation is the content, not the bar (ADR 0016): the shell keeps one distance from
         every reserved box, and measuring this one from the outside of the bar's padding would put
         the agent's button further from this composer than from the one next to it. -->
    <section
        :class="[
            'mail-compose relative bg-background px-5 pb-3',
            fill ? 'flex min-h-0 flex-1 flex-col pt-2' : 'flex-none pt-[0.6rem]'
        ]"
        ref="draftPane"
        data-slot="mail-draft"
        :data-fill="fill || undefined"
        :data-note-dropping="draftDrop.dropping.value || undefined"
        @dragover="overDrop"
        @drop="onDrop"
    >
        <div ref="box" :class="['flex flex-col items-start gap-2', fill && 'min-h-0 w-full flex-1']">
            <!--
                No "Draft — not sent yet" banner here. A box with a To field, a Subject field and a
                Send button under it is a reply being written; saying so in a badge on top of it is
                the interface reading its own label out. Where it *is* worth saying is where the mail
                is a row among mails that did go — the folder listing and the tree, which both mark
                it — because that is where the two are otherwise indistinguishable.
            -->
            <p v-if="failure || refused" class="px-[0.1rem] py-2 text-destructive" data-testid="mail-draft-failure">
                {{ failure || refused }}
            </p>

            <label class="flex w-full items-start gap-2">
                <span class="w-14 flex-none text-[0.8125rem] leading-8 text-muted-foreground">To</span>
                <AddressField
                    v-model="toField"
                    label="To"
                    placeholder="somebody@example.com"
                    :suggest="suggest"
                    :readonly="!canEdit"
                    @edit="scheduleHeaders"
                />
                <Button v-if="!showCc && canEdit" variant="ghost" size="sm" type="button" @click="showCc = true">
                    Cc
                </Button>
            </label>
            <label v-if="showCc" class="flex w-full items-start gap-2">
                <span class="w-14 flex-none text-[0.8125rem] leading-8 text-muted-foreground">Cc</span>
                <AddressField
                    v-model="ccField"
                    label="Cc"
                    :suggest="suggest"
                    :readonly="!canEdit"
                    @edit="scheduleHeaders"
                />
            </label>
            <label class="flex w-full items-center gap-2">
                <span class="w-14 flex-none text-[0.8125rem] text-muted-foreground">Subject</span>
                <Input
                    v-model="subjectField"
                    class="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-[0.6rem] focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring"
                    type="text"
                    :readonly="!canEdit"
                    @input="scheduleHeaders"
                />
            </label>
            <p v-if="fields.attachmentIds.length > 0" class="text-[0.8125rem] text-muted-foreground">
                Carrying {{ fields.attachmentIds.length }}
                {{ fields.attachmentIds.length === 1 ? "attachment" : "attachments" }}.
            </p>

            <!-- The product's own editor, over this draft's own document: the same live preview, slash
                 commands, paste handling and embeds as any page. `note-composer` is the editor's class
                 for "this is a box, not a page" — it drops the 40vh of scroll room a document reserves
                 under its last line, and the reading measure that would otherwise centre a reply in
                 the middle of a wide pane. -->
            <div
                :class="[
                    'mail-compose-editor note-focus-ring w-full overflow-hidden rounded-lg border border-border bg-background',
                    fill && 'flex min-h-0 flex-1 flex-col'
                ]"
            >
                <NoteEditor
                    v-if="handle"
                    :key="editorKey"
                    ref="editor"
                    :doc="handle.doc"
                    :presence="handle.presence"
                    :embed="embed"
                    :commands="commands"
                    :outbound="outbound"
                    :extensions="extensions"
                    :readonly="!canEdit"
                    :class="['note-composer', fill && 'note-composer-fill']"
                    :placeholder="
                        fields.mode === 'new'
                            ? 'Write your mail, or press / for commands'
                            : 'Write a reply, or press / for commands'
                    "
                />
            </div>

            <div class="flex items-center gap-2">
                <Button size="sm" type="button" :disabled="sending || !canEdit || stillQueued" @click="send">
                    {{ sending || onItsWay ? "Sending…" : refused ? "Send again" : "Send" }}
                </Button>
                <Button v-if="canEdit" variant="ghost" size="sm" type="button" :disabled="sending" @click="discard">
                    Discard
                </Button>
                <span v-if="progress" class="text-[0.8125rem] text-muted-foreground">{{ progress }}</span>
                <template v-else-if="retrying">
                    <span class="text-[0.8125rem] text-muted-foreground" data-testid="mail-draft-retrying">
                        Not sent yet, trying again{{ retrying.retryAt ? ` at ${clock(retrying.retryAt)}` : "" }}
                        <template v-if="retrying.error">— {{ retrying.error }}</template>
                    </span>
                    <Button variant="ghost" size="sm" type="button" :disabled="stopping" @click="stopSending">
                        Stop
                    </Button>
                </template>
                <span
                    v-else-if="onItsWay"
                    class="text-[0.8125rem] text-muted-foreground"
                    data-testid="mail-draft-sending"
                >
                    Sending. You can close this; it goes either way.
                </span>
                <span
                    v-else-if="fields.queuedAt && !fields.sending"
                    class="text-[0.8125rem] text-muted-foreground"
                    data-testid="mail-draft-queued"
                    >{{
                        stillQueued
                            ? "Waiting to send. It goes when this machine can reach the server."
                            : "This was waiting to send. If it has not arrived, send it again."
                    }}</span
                >
            </div>
        </div>
    </section>
</template>
