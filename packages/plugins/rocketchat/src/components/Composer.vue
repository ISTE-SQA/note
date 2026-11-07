<script setup lang="ts">
import { convert } from "../lib/outbound";
import { createDraft, dropEmptyDraft, listDrafts, readSending } from "../lib/draft";
import { deliver, dropOutgoing, isOutgoing, putOutgoing, textForEdit } from "../lib/outgoing";
import { editAnswered, intendEdit } from "../lib/pending-edits";
import { readUploadPolicy, type UploadPolicy } from "../lib/config";
import { commandIn, draftedCommand, type ChatCommand } from "../lib/commands";
import { chatCommandCompletions } from "../lib/command-complete";
import { askForm, useFormHost } from "../lib/forms";
import { formFields, matchAnswers, readForm, readFormValues, valueOf } from "../lib/surface";
import {
    CONTENT,
    NoteEditor,
    appendEmbed,
    blockSource,
    completionSources,
    containerCommands,
    containerDrop,
    editOnUp,
    keyboardEmoji,
    mentions,
    sendOnEnter,
    tableCommand,
    tableImport,
    takeFilesAtEnd,
    type AppendEmbedOptions,
    type Mentionable
} from "@note/editor-document";
import type { ContainerContext, DocumentHandle } from "@note/plugin-api";
import type { Container, RenderMode } from "@note/protocol";
import { searchCustomEmoji, useCustomEmoji } from "../lib/custom-emoji";
import { customEmojiCompletions } from "../lib/custom-emoji-complete";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";

/**
 * Writing a message (§7.7).
 *
 * **The composer is the document editor over a real document.** It was already the editor — but in
 * `v-model` mode over a string in view state, which meant it drew no embed, offered no way to insert
 * one, and threw the message away when the tab closed. It is now bound to a `rocketchat-draft`
 * container's CRDT (`draft.ts`), so `/embed`, `/reference` and a drop from the sidebar all work here
 * exactly as they do on a page, and a half-written message is still here tomorrow.
 *
 * **Nothing exists until somebody engages.** A room that is opened and read gains no container: the
 * box below is inert until it is clicked or tabbed into, and the draft is made then. An empty one is
 * removed again when the room is closed. After a message goes, a fresh draft is made straight away and
 * focused, so Enter-then-keep-typing is what it always was — except on a phone, where focusing it
 * raised the keyboard again the moment the send had put it away; there the fresh draft waits for a tap.
 *
 * **One box, several drafts.** A room can hold more than one unsent message and always could — two
 * windows, a person and the agent, a second thing to say before the first is finished — and this box
 * used to bind to the first of them and pretend the rest were not there: they were invisible here,
 * they all opened as this one from the tree, and the one the agent had just written could sit behind
 * another for days. So the box lists them (`listDrafts`), says which it is holding (`2/3`), steps
 * between them with the arrows and starts one more with **+**. Stepping away from a draft nobody
 * wrote in throws it away, so the count is the number of messages somebody is actually in the middle
 * of rather than the number of times a box was clicked.
 *
 * **What a chat message cannot carry is exported rather than dropped.** RocketChat's markdown is a
 * subset of ours, and a container embedded in a message is not text at all. So on the way out:
 *
 * - the syntax is converted (`outbound.ts`), so `**bold**` arrives as bold and not as asterisks;
 * - a **reference** — which is what shift-dropping a container produces (ADR 0012) — is its title,
 *   except a reference to a **file**, which is that file, uploaded like an embed;
 * - an **embed** is rendered to a picture by the platform (D13) and attached to the message. That
 *   picture is what the recipient gets; the copy in here still shows the container it came from.
 *
 * **Sending is a platform action.** The button calls this plugin's service through the platform,
 * which checks that this user may write here first. There is no path to it from the agent: §8's limit
 * is that the agent may draft and may never send, and it is kept by there being no send tool at all —
 * what the agent *can* do is create one of these drafts, which then turns up in this box.
 */
const props = defineProps<{
    ctx: ContainerContext;
    /** The room container this posts into. */
    roomId: string;
    /** RocketChat's id for the message being replied to, when this composer is inside a thread. */
    threadId?: string;
    /**
     * Which of the room's drafts to open with, when the host knows: `DraftView` passes the container
     * it *is*.
     *
     * Without it a draft opened from the tree showed whichever draft this box would have picked
     * anyway — the first — so two rows with different titles opened the same text, and the one thing a
     * person does to review what the agent wrote (open it, read it, send it) sent something else.
     * Only the opening choice: the arrows move from here like anywhere else.
     */
    draftId?: string;
    placeholder?: string;
    /**
     * The last thing this account said that the server would still accept a correction to, asked at
     * the moment ↑ is pressed.
     *
     * A **function**, because the answer expires: the server's editing window is a clock, and a value
     * computed when the transcript last changed would go on saying "yes" long after the server had
     * started saying no. Decided by the conversation, which is what holds the transcript, this
     * account's handle and the server's policy; the composer's part is the gesture.
     */
    correctable?: () => { containerId: string } | undefined;
    /**
     * The address the chat server calls itself by, mirrored onto the server container.
     *
     * Only quoting needs it, and quoting cannot be faked: RocketChat turns a link into a quote when
     * it is written against exactly this host, and against no other. Absent, an embedded message goes
     * out as a picture like every other embed — which is a worse answer than a quote and a much better
     * one than a link that renders as a link.
     */
    siteUrl?: string;
    /**
     * What this server will take as an attachment, read off the server container (`readUploadPolicy`).
     *
     * Passed rather than looked up here for the same reason {@link siteUrl} is: this component is
     * given a room, and the policy is the *server's*. Absent — a composer mounted before the mirror
     * has asked — falls back to a stock RocketChat's own answer rather than to "anything".
     */
    uploads?: UploadPolicy;
    /**
     * Who `@` offers, best first — asked each time the menu opens, because the people who spoke last
     * change while the box is open. Decided by the conversation, which holds the transcript and the
     * server's people folder.
     */
    mentionable?: () => readonly Mentionable[];
    /**
     * The slash commands the server runs (ADR 0231), from the server container. A draft that starts
     * with one of them is not posted: Enter runs it, and an app's command opens its form.
     */
    commands?: readonly ChatCommand[];
}>();

const emit = defineEmits<{
    sent: [];
    edited: [containerId: string];
    /**
     * Which message this box is currently rewriting, or nothing. The transcript lights it up, and
     * that is the half of "you are correcting" that says *which one* — so the line above the box can
     * be three words rather than a sentence.
     */
    correcting: [containerId: string | undefined];
}>();

const draft = shallowRef<Container>();
/** The view this box is drawn in, which is the one that shows a form it opens (ADR 0231). */
const formHost = useFormHost();
/**
 * Every draft this box could be holding, in the order they were started — what the arrows step
 * through and what `2/3` counts.
 *
 * Kept beside {@link draft} rather than derived from it because it is a listing and the attached one
 * is a document: the row of arrows has to be right the moment the room is drawn, and it must go on
 * being right while somebody types, which is a different clock from the one the editor runs on.
 */
const drafts = shallowRef<Container[]>([]);
/** Where the box is in that row. `-1` for the moment between letting one go and attaching the next. */
const position = computed(() => drafts.value.findIndex((candidate) => candidate.id === draft.value?.id));
const handle = shallowRef<DocumentHandle>();
const starting = ref(false);
const sending = ref(false);
const failure = ref("");
/** Bumped on every edit, so the Send button knows whether there is anything to send. */
const revision = ref(0);
/**
 * The attached draft as it is **now**: the service writes a form onto it (ADR 0231) and the agent its
 * `answers`, neither of which is a change to the document the editor follows.
 */
const draftNow = shallowRef<Container>();
watch(draft, (current) => {
    draftNow.value = current;
});
const draftSettings = computed(() => (draftNow.value?.config as Record<string, unknown> | null) ?? {});
/** The command the text in the box runs, when it starts with one this server has. */
const call = computed(() => {
    void revision.value;
    return correcting.value ? undefined : commandIn(text(), props.commands ?? []);
});
/**
 * The app form this draft holds, unsubmitted — and then **the form is the draft** (ADR 0231). The box
 * draws it as one card instead of an editor, so there is nowhere to write beside it, and a draft holds
 * at most one form because `form` is one value. What a command line opens either replaces the draft it
 * was the whole of, or goes into a draft of its own beside the message it was written above.
 */
const heldForm = computed(() => readForm(draftSettings.value));
/**
 * A form the agent drafted (`command` and `answers`) and nobody has opened yet. It is the form as much
 * as an opened one is — the same card — and opening it runs the command, so the app's own form comes
 * up with the answers in it.
 */
const draftedForm = computed(() => {
    void revision.value;
    return heldForm.value ? undefined : draftedCommand(draftSettings.value, text(), props.commands ?? []);
});
/** The card the box draws instead of an editor, for a draft that is a form — opened or drafted. */
const card = computed(() => {
    const form = heldForm.value;
    if (form) {
        return { title: form.view.title?.text || "A form", summary: formSummary.value };
    }
    const drafted = draftedForm.value;
    if (drafted) {
        const command = drafted.command;
        // The line's own words, else what the agent drafted for the form's first text field — the
        // question. Not "the first answer": the stored config's key order is the database's.
        const answers = draftSettings.value.answers as Record<string, unknown> | undefined;
        const lead = command.formLead ? answers?.[command.formLead] : undefined;
        const first = typeof lead === "string" ? lead : undefined;
        return {
            title: command.formTitle || command.description || `/${command.command}`,
            summary: drafted.args || first || ""
        };
    }
    return undefined;
});
/** What the card says about an opened form after its title: the first thing written into it. */
const formSummary = computed(() => {
    const form = heldForm.value;
    if (!form) {
        return "";
    }
    const { values } = matchAnswers(form.view, draftSettings.value.answers, readFormValues(draftSettings.value));
    for (const field of formFields(form.view)) {
        const value = valueOf(field, values);
        if ((field.kind === "text" || field.kind === "multiline") && typeof value === "string" && value.trim()) {
            return value.trim().split("\n")[0]!;
        }
    }
    return form.args ?? "";
});
let unwatch: (() => void) | undefined;
/** The current room's look for a draft, so `focus` knows whether it is aiming at an editor or at the stand-in. */
let settled: Promise<void> = Promise.resolve();
/** Set while `focus` puts the caret on the stand-in, whose focus would otherwise start a draft. */
let quietly = false;
/**
 * What was typed or pasted into the stand-in before the draft it started existed — put into that draft
 * when it does, so the first letters of a message are not the price of the box being lazy.
 */
let typedAhead = "";

const box = useTemplateRef<HTMLElement>("box");
const host = useTemplateRef<HTMLElement>("host");
const rest = useTemplateRef<HTMLButtonElement>("rest");
const catcher = useTemplateRef<HTMLTextAreaElement>("catcher");
const editor = useTemplateRef<{
    select(from: number, to: number): boolean;
    toEnd(): boolean;
    view(): Parameters<typeof takeFilesAtEnd>[2] | undefined;
}>("editor");
let release: (() => void) | undefined;
let stopChanges: (() => void) | undefined;
/** The box changing shape — a drag on the grip, a pane resized, a line wrapping — is a remeasure. */
let watchBox: ResizeObserver | undefined;
onMounted(() => {
    if (box.value) {
        release = props.ctx.ui.reserve(box.value);
    }
    if (host.value) {
        watchBox = new ResizeObserver(() => remeasure());
        watchBox.observe(host.value);
    }
    stopChanges = props.ctx.containers.onChanged((event) => {
        // Drawn from containers, not from their text: a document settling is nothing to redraw (ADR 0135).
        if (event.change === "content") {
            return;
        }
        if (event.containerId === draft.value?.id) {
            // Gone, or filed somewhere else: either way this box is no longer the way into it.
            if (event.change === "deleted" || event.change === "moved") {
                detach();
                draftsMayHaveChanged();
                return;
            }
            // Its settings: a form the service opened on it, answers the agent drafted (ADR 0231).
            const id = event.containerId;
            void props.ctx.containers
                .get(id)
                .then((fresh) => {
                    if (draft.value?.id === id) {
                        draftNow.value = fresh;
                    }
                })
                .catch(() => undefined);
            return;
        }
        // A sibling appearing or going: the one that is attached is unaffected, but the row of arrows
        // above it counts them, so `2/3` would go on saying 3 after somebody in another window sent
        // one of the three.
        if (event.parentId !== props.roomId) {
            return;
        }
        if (event.change === "deleted") {
            // Only a draft this box knows about can change what it counts; a message going is not one.
            if (drafts.value.some((candidate) => candidate.id === event.containerId)) {
                draftsMayHaveChanged();
            }
        } else if (event.change === "created" || event.change === "restored") {
            siblingAppeared(event.containerId);
        }
    });
});

/*
 * **No grip on this box.** It grows with what is written and shrinks when it is deleted, and that is
 * the whole of its sizing. A draggable top edge was tried three ways — as a ceiling, as a fixed size
 * and as a floor — and each let the box be dragged to a height its text then contradicted, so it was
 * removed on 2026-09-13 ("this does just annoying things"). The agent's composer still has one.
 */

// `within` the draft: a picture pasted here is filed under it, and the page around this box is the room.
const embed = (containerId: string, element: HTMLElement, options?: { mode?: RenderMode; readonly?: boolean }) =>
    props.ctx.ui.embed(containerId, element, { ...options, within: here.value.containerId });
// Enter posts the message and Shift-Enter starts a line — the chat convention, and the one place
// this editor behaves differently from a page. The drop handler is the editor's own, so a container
// dropped here becomes an embed (shift for a reference) exactly as it would in a document — this
// plugin used to have a handler of its own that could only make references.
/**
 * Both aimed at the **draft** rather than at the room: a table made with `/table` belongs to the
 * message being written, and goes with it when it is sent or thrown away. Computed because the draft
 * does not exist until somebody clicks the box — the editor is built after that, which is when these
 * are read (`NoteEditor.vue` takes them at mount).
 */
const here = computed(() => ({ containerId: draft.value?.id ?? props.roomId }));
const customEmoji = useCustomEmoji();
const commands = computed(() => [tableCommand(props.ctx, here.value), ...containerCommands(props.ctx, here.value)]);
const extensions = computed(() => [
    containerDrop(props.ctx, here.value),
    // The grips, so a table can be moved around a message being written. `sections: false`: a chat
    // message has no headings worth dragging out of it.
    blockSource(props.ctx, { ...here.value, sections: false }),
    // A markdown table pasted into a message becomes a table container, as it does on a page.
    tableImport(props.ctx, here.value),
    sendOnEnter((typed) => void send(typed)),
    editOnUp(() => correct()),
    mentions(() => props.mentionable?.() ?? []),
    // The server's own emoji after a colon, read each time so a list that arrives later is offered.
    completionSources.of(customEmojiCompletions(() => customEmoji.value.list)),
    // The server's slash commands after a `/` at the start of the message (ADR 0231).
    completionSources.of(chatCommandCompletions(() => (correcting.value ? [] : (props.commands ?? [])))),
    // And in the phone's emoji panel, which the shell draws and so cannot look them up itself.
    keyboardEmoji.of((query) =>
        searchCustomEmoji(customEmoji.value.list, query).flatMap((emoji) => {
            const src = customEmoji.value.url(emoji.name);
            return src ? [{ name: emoji.name, src }] : [];
        })
    )
]);

/**
 * What is in the box.
 *
 * `typed` is the editor's own answer, handed over by the keystroke that asked for the send — and it
 * wins where it is given, because the editor's changes reach this CRDT a beat later and "a beat" is
 * longer than the gap between somebody's last letter and their Return. See `sendOnEnter`.
 */
function text(typed?: string): string {
    if (typed !== undefined) {
        return typed;
    }
    return handle.value ? handle.value.doc.getText(CONTENT).toString() : "";
}

/**
 * Bumped whenever the whole text is replaced, to rebuild the editor from the document.
 *
 * A splice into the CRDT is not enough on its own: the editor's binding treats a change made *by this
 * peer* as one it made itself and does not apply it back, so the document held the recalled message
 * and the box on screen stayed empty — and Enter then rewrote somebody's sentence to whatever had
 * been typed after the blank. Measured: draft document "recall me please", box "".
 *
 * Remounting is honest here and cheap: the document is the source of truth either way, this happens
 * only on the three deliberate whole-text replacements (recall, cancel, after a correction is saved),
 * and the caret is put back by `focusWhenReady` as it is for every other way the editor appears.
 */
const editorKey = ref(0);

/** Replaces everything in the box. One splice, so it undoes as one and syncs as one. */
function setText(value: string): void {
    const opened = handle.value;
    if (!opened) {
        return;
    }
    const content = opened.doc.getText(CONTENT);
    const length = content.length;
    if (length > 0) {
        content.delete(0, length);
    }
    if (value) {
        content.insert(0, value);
    }
    opened.doc.commit();
    revision.value += 1;
    editorKey.value += 1;
}

/* --- correcting what was just said ------------------------------------------------------------ */

/**
 * The message this box is rewriting, while it is rewriting one.
 *
 * Two ways in: ↑ in an empty box, which is the chat convention for "let me fix that", and **Edit** on
 * the message's own right-click menu, which is how you reach one further up. There is no pencil drawn
 * on the message itself, because the box you type in is where you type, and a second editor opening
 * inside the transcript is a second place for the same sentence to live.
 *
 * The draft is reused rather than a new document made — it is the same box, doing the same thing with
 * a different destination — so `/table`, an embed, a drop, undo and the resize all keep working
 * without knowing about any of this. What changes is where Enter sends it, and that is one branch.
 */
const correcting = shallowRef<{ containerId: string }>();

// One place, so that every way in and out of a correction announces itself: ↑, the menu, Escape, the
// save, and leaving the room. Five call sites emitting for themselves is five chances for the
// transcript to keep a message lit that nothing is aimed at any more.
watch(correcting, (value) => emit("correcting", value?.containerId));

/**
 * What was in the box before a correction took it over, put back when the correction ends.
 *
 * ↑ needs none of this — it is only offered when the box is empty. The menu is the reason: it can be
 * used halfway through writing something else, and a gesture that silently threw away a half-written
 * message would be a gesture nobody uses twice. Kept as text rather than as a document, because it
 * goes back in through the same one-splice replacement everything else here uses.
 */
let stashed = "";

/**
 * The message's text as it was when the correction took it over — what the row above is drawing.
 * Handed to `pending-edits.ts` on save, because the row goes on drawing the correction until the
 * mirror's text has moved off this.
 */
let original = "";

/**
 * Takes the offer, if there is one. Answers whether it did — `editOnUp` hands the key back when not,
 * so ↑ in a box with nothing to correct is ↑ in an empty document, which does nothing.
 */
function correct(): boolean {
    const offer = props.correctable?.();
    if (!offer || correcting.value || !handle.value || props.ctx.permission.value === "view") {
        return false;
    }
    // The key is taken now and the text arrives in a moment: `editOnUp` needs a synchronous yes or no,
    // and the *answer* — is there a message of mine the server would still take — is synchronous. Only
    // its text is a fetch, and it is fetched rather than taken from the transcript because a message
    // sent seconds ago is one the transcript may not have read yet.
    void startCorrection(offer.containerId);
    return true;
}

/**
 * Correcting **that** message: the menu's half of the gesture, and what ↑ goes through as well.
 *
 * Whether the server would still take it is decided by the conversation before this is called — it is
 * what holds the policy and the clock — so this is the mechanism and not the judgement. The box may
 * not exist yet (a room that has only been read has no draft) and it may hold something already, and
 * both are handled here rather than at each call site.
 */
async function startCorrection(containerId: string): Promise<void> {
    if (props.ctx.permission.value === "view" || correcting.value?.containerId === containerId) {
        return;
    }
    if (!handle.value) {
        await begin();
    }
    if (!handle.value) {
        return;
    }
    // Only the *draft* is stashed. Switching straight from one correction to another must not put
    // somebody's last message where their unsent one was.
    if (!correcting.value) {
        stashed = text();
    }
    correcting.value = { containerId };
    void fill(containerId);
}

async function fill(containerId: string): Promise<void> {
    const markdown = await props.ctx.containers
        .contents([containerId])
        .then((texts) => texts.get(containerId) ?? "")
        // A message whose text cannot be read is a correction that would rewrite it to nothing, so
        // the box stays empty and Enter — which needs something in it — does nothing.
        .catch(() => "");
    // Still the same correction: ↑, then Escape, then a fetch landing late must not refill the box.
    if (correcting.value?.containerId !== containerId) {
        return;
    }
    original = markdown;
    setText(markdown);
    await nextTick();
    focusWhenReady();
}

/** Escape puts it back — the message as it was, and whatever was in the box before it. */
function cancelCorrection(): void {
    if (!correcting.value) {
        return;
    }
    correcting.value = undefined;
    setText(stashed);
    stashed = "";
    void nextTick(() => focusWhenReady());
}

/**
 * ↑ on the box before it has become an editor.
 *
 * A room that has only been read has no draft and therefore no editor to bind a keymap to — the
 * placeholder is a `<button>`, and this is its half of the same gesture. Engaging first is exactly
 * what clicking does, so the draft that gets made is the one that would have been made anyway.
 */
async function correctFromRest(): Promise<void> {
    const offer = props.correctable?.();
    if (offer) {
        await startCorrection(offer.containerId);
    }
}

/**
 * A container dropped **anywhere on the room**, put at the end of the message being written.
 *
 * The transcript is nearly the whole window and the composer is a box at the bottom of it, so the
 * obvious gesture — drag a diagram onto the conversation — used to hit the one surface that could not
 * take it. Worse, the box only accepts a drop *after* it has become an editor, so a room nobody had
 * typed in yet refused the drop twice over.
 *
 * The draft is made here if there is none, which is the same thing clicking the box does: a drop is
 * somebody starting a message.
 */
async function accept(containerId: string, mode: "embed" | "link", options?: AppendEmbedOptions): Promise<void> {
    if (props.ctx.permission.value === "view") {
        return;
    }
    if (!handle.value) {
        await begin();
    }
    const opened = handle.value;
    if (!opened || !draft.value) {
        return;
    }
    await appendEmbed(props.ctx, opened, draft.value.id, containerId, mode, options);
    revision.value += 1;
    // **Rebuilt from the document**, for the reason `editorKey` exists: a splice made by this peer is
    // one the editor's binding takes for its own and does not apply back, so the embed landed in the
    // draft and the box on screen went on showing its placeholder. Measured with the quote button:
    // the draft container held `!embed[…]{mode=embed}` while the composer read "Write a message…".
    // Every way in here has the same shape — a drop from the sidebar, a drop on the transcript, the
    // quote action — and all of them were putting containers into a document nobody could see.
    editorKey.value += 1;
    await nextTick();
    focusWhenReady();
}

/**
 * Files dropped **anywhere on the room** — from the desktop, another application, a download bar —
 * put at the end of the message being written.
 *
 * The editor took a dropped file all along, but only the editor: the transcript, which is nearly the
 * whole window, refused one, and the box refused it too until somebody had clicked it into an editor.
 * So the gesture worked only on the one line at the bottom, and only the second time. The draft is
 * made here if there is none, as for a dropped container ({@link accept}); then the files take the
 * editor's own path — a file container under the draft, drawn at once while it uploads.
 */
async function acceptFiles(files: File[]): Promise<void> {
    if (props.ctx.permission.value === "view" || files.length === 0) {
        return;
    }
    if (!handle.value) {
        await begin();
    }
    const into = draft.value?.id;
    if (!into) {
        return;
    }
    // The editor mounts a frame or two after the draft is attached.
    for (let attempt = 0; attempt < 60; attempt += 1) {
        const view = editor.value?.view();
        if (view) {
            takeFilesAtEnd(props.ctx, into, view, files);
            focusWhenReady();
            return;
        }
        await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    props.ctx.ui.toast("Could not add the file to the message", { kind: "error" });
}

// `startCorrection` is here as well as behind ↑ because the transcript's own right-click menu is the
// way to reach a message further up than the last one, and the conversation is what draws that menu.
defineExpose({ accept, acceptFiles, startCorrection, focus, take });

const canSend = computed(() => {
    // Read so that the computed re-runs on every edit: the text lives in a CRDT, which Vue cannot see.
    void revision.value;
    return (!!card.value || text().trim().length > 0) && !sending.value;
});

/** Whether anything has been written. Same reading of the CRDT, without the send's own guard. */
const hasText = computed(() => {
    void revision.value;
    return text().trim().length > 0;
});

/* --- the controls in the corner, and the room they need ----------------------------------------- */

/**
 * The strip sits **inside** the box, in the bottom right corner, over the text rather than above it.
 *
 * A row of chrome above the box is a row the box pays for always: an empty composer in a room nobody
 * has typed in became two lines tall to carry a counter about drafts that mostly do not exist. In the
 * corner it costs nothing until it is in the way — which is the whole of the arrangement below.
 */
const strip = useTemplateRef<HTMLElement>("strip");

/** How wide the strip is: the form card keeps its buttons clear of it, as text does with `reserve`. */
const stripWidth = ref(0);
watch(
    [() => strip.value, () => drafts.value.length, card, hasText],
    async () => {
        await nextTick();
        stripWidth.value = strip.value?.offsetWidth ?? 0;
    },
    { immediate: true }
);

/** The air kept between the last thing written and the controls, in pixels. */
const CONTROL_GAP = 6;

/**
 * How much of the bottom of the box is being kept clear for the controls, in pixels.
 *
 * Zero nearly always: the controls float over the empty end of a short last line, and adding padding
 * for them there would move the text somebody is writing for the sake of a button they are not
 * looking at. It becomes the strip's height in the two cases where floating would hide something —
 * the last line has grown along far enough to run underneath them, or the box has started to scroll,
 * where the strip stands still while the text passes beneath it.
 */
const reserve = ref(0);

/** The lowest block in the editor: the last line, or the card of an embed at the end of the message. */
function bottomMost(content: HTMLElement): HTMLElement | undefined {
    let found: HTMLElement | undefined;
    let lowest = Number.NEGATIVE_INFINITY;
    for (const child of content.children) {
        const rect = child.getBoundingClientRect();
        if (rect.bottom > lowest) {
            lowest = rect.bottom;
            found = child as HTMLElement;
        }
    }
    return found;
}

/**
 * Where the writing in that block actually ends — a `Range` over its contents rather than the
 * element's own box, which is the full width of the editor whatever is in it and would read as "in
 * the way" for every line ever typed. The *last* client rect, because a wrapped line has one per
 * visual row and only the bottom one can reach the corner. A line with nothing in it has none, and an
 * embed's card has one the width of the box, which is the right answer for both.
 */
function writtenTo(block: HTMLElement): number {
    const range = document.createRange();
    range.selectNodeContents(block);
    const rects = range.getClientRects();
    const last = rects.item(rects.length - 1);
    return last ? last.right : block.getBoundingClientRect().left;
}

function measure(): void {
    const scroller = host.value?.querySelector<HTMLElement>(".cm-scroller");
    const content = host.value?.querySelector<HTMLElement>(".cm-content");
    const controls = strip.value;
    if (!scroller || !content || !controls) {
        reserve.value = 0;
        return;
    }
    const held = reserve.value;
    // Scrollable *without* what is already being kept clear, or the reservation is its own reason to
    // go on reserving and the box never comes back down.
    const scrolls = scroller.scrollHeight - held > scroller.clientHeight + 1;
    const block = bottomMost(content);
    // Horizontal only. The strip's left edge does not move when the padding below it changes, so the
    // question "would this line run into the controls" has the same answer before and after the
    // answer is acted on — which is what stops the two from oscillating a frame apart.
    const reaches = block ? writtenTo(block) > controls.getBoundingClientRect().left - CONTROL_GAP : false;
    reserve.value = scrolls || reaches ? Math.round(controls.getBoundingClientRect().height) + CONTROL_GAP : 0;
}

/**
 * Measured on the next frame and once per frame, because everything that changes the answer changes
 * it in bursts: a keystroke rewraps a line, the grip drags the box through a hundred heights, and the
 * padding this writes is itself a resize that comes back through the observer.
 */
let scheduled: number | undefined;

function remeasure(): void {
    if (scheduled !== undefined) {
        return;
    }
    scheduled = requestAnimationFrame(() => {
        scheduled = undefined;
        measure();
    });
}

watch([revision, hasText, () => drafts.value.length, () => handle.value, editorKey], remeasure);

/** Opens a draft's document and starts watching it, so the Send button follows what is typed. */
async function attach(container: Container): Promise<void> {
    draft.value = container;
    const opened = await props.ctx.document(container.id);
    await opened.ready;
    handle.value = opened;
    unwatch?.();
    unwatch = opened.doc.subscribe((batch) => {
        revision.value += 1;
        // Only what was typed *here*. The same draft is synced from other windows and written by the
        // agent, and neither of those is this person typing in this room.
        if ((batch as { by?: string } | undefined)?.by === "local") {
            typed();
        }
    });
    revision.value += 1;
}

/** Lets go of the draft without touching it — it is somebody else's now, or it is gone. */
function detach(): void {
    unwatch?.();
    unwatch = undefined;
    handle.value = undefined;
    draft.value = undefined;
    correcting.value = undefined;
    stashed = "";
    typedAhead = "";
    revision.value += 1;
}

/**
 * What is already here — the agent's drafts, the ones from before this tab was closed, another
 * window's.
 *
 * **A refresh as well as an opening.** It is called on mount, on a room change, and every time
 * something under the room appears or goes, so it has to leave a box that is being typed into exactly
 * as it found it: the listing updates the arrows, and only a box holding *nothing* is given a draft
 * to hold. The one exception is an attached draft that is no longer in the listing — sent or thrown
 * away from another window — which is let go here rather than left bound to a row the server has
 * taken away.
 */
/**
 * Sent drafts found in a listing — this window's own, still on their way, or another window's, or one
 * a closed window left mid-send — handed to the conversation to draw. The body is read once here; the
 * row does not follow later edits to it, because nothing edits a message that has been sent.
 */
async function adoptOutgoing(sent: Container[]): Promise<void> {
    const unknown = sent.filter((candidate) => !isOutgoing(props.roomId, candidate.id));
    if (unknown.length === 0) {
        return;
    }
    const texts = await props.ctx.containers
        .contents(unknown.map((candidate) => candidate.id))
        .catch(() => new Map<string, string>());
    for (const candidate of unknown) {
        const sending = readSending(candidate);
        // One that says what it became is not on its way: it is that message (`finished`).
        if (sending && !sending.adoptedAs) {
            putOutgoing(props.roomId, {
                draft: candidate,
                body: texts.get(candidate.id) ?? "",
                threadId: props.threadId ?? "",
                sending
            });
        }
    }
}

async function load(): Promise<void> {
    if (starting.value) {
        return;
    }
    try {
        const listed = await listDrafts(props.ctx, props.roomId, props.threadId ?? "");
        // A draft that has been sent is a message on its way, not something this box can hold: the
        // conversation draws it (ADR 0025).
        const found = listed.filter((candidate) => !readSending(candidate));
        await adoptOutgoing(listed.filter((candidate) => readSending(candidate)));
        drafts.value = found;
        const attached = draft.value;
        if (attached && !found.some((candidate) => candidate.id === attached.id)) {
            detach();
        }
        // `begin`, or a switch, may have made or taken one while the listing was in flight; the box
        // has a draft either way, and attaching a second would leave the editor bound to a document
        // nobody is writing into.
        if (starting.value) {
            return;
        }
        if (draft.value) {
            await giveWayToNewer(found);
            return;
        }
        const asked = found.find((candidate) => candidate.id === props.draftId);
        const wanted = asked ?? found[0];
        if (wanted) {
            await attach(wanted);
            if (!asked) {
                await giveWayToNewer(found);
            }
        }
    } catch (error) {
        props.ctx.log.debug("could not look for a draft", { error: String(error) });
    }
}

/**
 * **An empty box gives way to a draft that arrived after it** — the agent's, or one from another
 * window. Otherwise the agent's poll sat behind a blank draft while the box showed nothing, and the
 * blank one was only ever there because somebody once clicked the box. Only a box with nothing in it,
 * and only for a newer draft: a box somebody has written in is theirs, and an empty one they just made
 * with **+** is the newest there is. The focus is not moved: the agent finishing is not a reason to
 * take it.
 */
async function giveWayToNewer(found: Container[]): Promise<void> {
    const current = draft.value;
    if (!current || correcting.value || sending.value || card.value || text().trim()) {
        return;
    }
    const newer = found.filter((candidate) => candidate.id !== current.id && candidate.createdAt > current.createdAt);
    const target = newer[newer.length - 1];
    if (!target) {
        return;
    }
    // Shown, not swapped: the blank draft is left as it is. This runs in every window that has the
    // room open, prompted by somebody else's draft rather than by anything done here, and a window
    // whose copy of the text is a beat behind would delete a draft another window is typing into.
    // The blank one goes the ordinary way, when somebody leaves it (`releaseDraft`).
    detach();
    await attach(target);
}

/**
 * A draft that appeared, or went, somewhere else.
 *
 * **The draft is a container, and the box only looked for it once.** `load` runs when the room is
 * opened and when it changes, so a window that had the room open before anybody started typing kept
 * the inert placeholder: the container existed, its CRDT was syncing, and this composer had never
 * been told to go and find it. Opening the room again picked it up — which is exactly the report,
 * "it appears after a reopen, and then live editing works fine". Live editing was never the broken
 * half; *finding* the document was.
 *
 * The same listener answers the other direction. Sending from the other window deletes the draft and
 * makes a fresh one, so a box still bound to the old container would be writing into a row the
 * server has taken away.
 *
 * Coalesced, because a room gains children for reasons that have nothing to do with drafts — a page
 * of mirrored history is forty creations in a second — and the answer to all of them is the same one
 * listing.
 */
let pendingLoad: ReturnType<typeof setTimeout> | undefined;

function draftsMayHaveChanged(): void {
    clearTimeout(pendingLoad);
    pendingLoad = setTimeout(() => {
        if (!starting.value) {
            void load();
        }
    }, 200);
}

/**
 * Something new in the room — and **almost never a draft**, so it is looked at before the room is.
 *
 * `load` lists every child of the room, because a draft can sit anywhere in it. Answering each
 * creation with that listing was the desktop app freezing during "Import the whole history": the
 * import writes thousands of messages into the room a few a second, every one of them re-listed the
 * whole room five hundred rows at a time, the listings overlapped once the room was large enough for
 * one to outlast the 200 ms debounce, and in the desktop app every page went through the main
 * process's copy — 598 listings of 500 rows for 100 messages into a 6,000-message room, 13 s of main
 * process CPU in 23 s. Now the new rows are read by id, together, and the room is listed only when
 * one of them is a draft.
 */
const appeared = new Set<string>();
let pendingLook: ReturnType<typeof setTimeout> | undefined;

function siblingAppeared(containerId: string): void {
    appeared.add(containerId);
    clearTimeout(pendingLook);
    pendingLook = setTimeout(() => void lookAtAppeared(), 200);
}

async function lookAtAppeared(): Promise<void> {
    const ids = [...appeared];
    appeared.clear();
    if (ids.length === 0) {
        return;
    }
    try {
        const rows = await props.ctx.containers.many(ids);
        if ([...rows.values()].some((row) => row.type === "rocketchat-draft")) {
            draftsMayHaveChanged();
        }
    } catch (error) {
        // Could not tell: list the room, which is what every creation used to cost.
        props.ctx.log.debug("could not read what appeared in the room", { error: String(error) });
        draftsMayHaveChanged();
    }
}

/**
 * Clicking the inert box: the container is made, and the caret goes into the editor that replaces it.
 *
 * **On a phone the keyboard comes up at the tap**, into the catcher under the box. The editor exists
 * only once the draft has been made and its document opened — a round trip or two — and a focus that
 * late is outside the tap, which Android answers by raising the keyboard slowly or not until a second
 * tap. What is typed in the meantime is carried into the editor (`landCaret`), as typed-ahead keys are.
 */
function begin(): Promise<void> {
    if (phoneShell() && !handle.value) {
        catcher.value?.focus({ preventScroll: true });
    }
    return start(true);
}

/** `focus: false` makes the draft without taking the focus — after a send on a phone (see `send`). */
async function start(focus: boolean): Promise<void> {
    if (draft.value || starting.value || props.ctx.permission.value === "view") {
        return;
    }
    starting.value = true;
    try {
        const created = await createDraft(props.ctx, props.roomId, props.threadId ?? "");
        // Appended here rather than waited for: a new draft is the last child of the room, the arrows
        // are on screen the instant the box becomes an editor, and the listing that the creation event
        // triggers a moment later agrees with this or corrects it.
        drafts.value = [...drafts.value, created];
        await attach(created);
        if (focus || typedAhead) {
            await landCaret();
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        typedAhead = "";
        starting.value = false;
    }
}

/**
 * ‹ and › — the box holds one of several, and this is how the others are reached.
 *
 * Borrowed from the way a chat client steps through versions of an answer, because it is the same
 * question ("which of these am I looking at?") and because there is nowhere in a one-line composer to
 * put a list. What the reader gets is `2/3` between two arrows: a count they did not have, and an
 * answer to "where did the message I was writing go".
 */
function step(delta: number): void {
    void switchTo(drafts.value[position.value + delta]);
}

/**
 * Putting down one draft and picking up another.
 *
 * `releaseDraft` first, which is what makes an emptied draft disappear: clearing the box and stepping
 * away is how somebody says they are not writing that after all, and the alternative — a tree slowly
 * filling with blank rows nobody can tell apart — is what the old single-draft box avoided by only
 * ever having one. Nothing is dropped while the caret is still in it (`dropEmptyDraft`).
 */
async function switchTo(target: Container | undefined): Promise<void> {
    if (!target || starting.value || sending.value || target.id === draft.value?.id) {
        return;
    }
    await releaseDraft();
    await attach(target);
    focusWhenReady();
}

/**
 * **+** — another message beside the one already being written.
 *
 * A person with something to say to two different people in the same room used to have to send the
 * first one to get an empty box back. The agent has always been able to leave a second draft here;
 * this is the same thing from the keyboard, and it is the only way to make one when the box in front
 * of you is full.
 */
async function another(): Promise<void> {
    if (starting.value || sending.value || props.ctx.permission.value === "view") {
        return;
    }
    await releaseDraft();
    await begin();
}

/**
 * The editor is mounted a tick or two after the draft exists; the caret follows when it does.
 *
 * **After the render**, which is what `nextTick` is doing at the two call sites that replace the whole
 * text: those rebuild the editor, and focusing the *outgoing* one puts the caret on an element that is
 * about to be destroyed — after which focus is on nothing, and the Escape that leaves a correction
 * goes to the document instead of to this box.
 */
function focusWhenReady(attempts = 40): void {
    // A form is a card, not an editor: its Open button is where the keyboard goes.
    const opener = host.value?.querySelector<HTMLElement>("[data-testid=composer-open-form]");
    if (card.value && opener) {
        opener.focus();
        return;
    }
    const target = host.value?.querySelector<HTMLElement>('[contenteditable="true"]');
    // **At the end**, not wherever the editor's state happens to hold the caret. A box that has just
    // been opened, filled or quoted into holds position 0 until somebody clicks, and when the draft
    // starts with an embed — a quote, as every quote does — position 0 is in front of the card, where
    // no caret can be. The end is where the next word goes; a card that ends the text is selected
    // instead (`landAt`).
    if (target && editor.value?.toEnd()) {
        return;
    }
    if (target) {
        target.focus();
        return;
    }
    if (attempts > 0) {
        requestAnimationFrame(() => focusWhenReady(attempts - 1));
    }
}

/** The caret after `at`, once the editor that replaces the stand-in has mounted. */
function selectWhenReady(at: number, attempts = 40): void {
    if (editor.value?.select(at, at)) {
        return;
    }
    if (attempts > 0) {
        requestAnimationFrame(() => selectWhenReady(at, attempts - 1));
    }
}

/** A draft has just been attached: what was typed ahead goes into it, and the caret goes after that. */
async function landCaret(): Promise<void> {
    const ahead = typedAhead + (catcher.value?.value ?? "");
    typedAhead = "";
    if (catcher.value) {
        catcher.value.value = "";
    }
    if (!ahead) {
        focusWhenReady();
        return;
    }
    setText(ahead);
    await nextTick();
    selectWhenReady(ahead.length);
}

/**
 * **Picking a room puts the caret in its box** — what the rail calls, through the conversation.
 *
 * Without making anything. A room that has only been read gains no draft (see the header), and a rail
 * clicked through ten rooms would otherwise make and throw away ten containers. So a room with a
 * draft gets the caret in its editor, and a room without one gets the focus on the stand-in, quietly:
 * the draft is made by the first key or paste that arrives there, and that key is kept
 * (`restKeydown`). Tabbing to the stand-in still starts one straight away, as it always did.
 */
async function focus(): Promise<void> {
    await settled;
    if (handle.value) {
        focusWhenReady();
        return;
    }
    const target = rest.value;
    if (!target || target.disabled) {
        return;
    }
    quietly = true;
    try {
        target.focus({ preventScroll: true });
    } finally {
        quietly = false;
    }
}

function engage(): void {
    if (!quietly) {
        void begin();
    }
}

/** A key on the stand-in: ↑ is a correction, a character is the start of a message. */
function restKeydown(event: KeyboardEvent): void {
    if (event.key === "ArrowUp") {
        event.preventDefault();
        void correctFromRest();
        return;
    }
    if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) {
        return;
    }
    event.preventDefault();
    typedAhead += event.key;
    void begin();
}

function pasteAhead(event: ClipboardEvent): void {
    const pasted = event.clipboardData?.getData("text/plain");
    if (!pasted) {
        return;
    }
    event.preventDefault();
    typedAhead += pasted;
    void begin();
}

watch(
    () => [props.roomId, props.threadId ?? ""].join("/"),
    (_next, previous) => {
        settled = (async () => {
            // Leaving a room takes the empty draft with it — but only after the *previous* one has
            // been let go, or clicking through the rail would delete the box being typed into.
            if (previous !== undefined) {
                await releaseDraft();
            }
            await load();
        })();
        return settled;
    },
    { immediate: true }
);

async function releaseDraft(): Promise<void> {
    const current = draft.value;
    const body = text();
    // A correction belongs to the room it was opened in. Carrying it to the next room would aim the
    // next Enter at a message in the one just left — and the message that was being written before it
    // belongs to that room too, so it goes out with the draft rather than into the next one.
    detach();
    if (current && (await dropEmptyDraft(props.ctx, current, body))) {
        drafts.value = drafts.value.filter((candidate) => candidate.id !== current.id);
    }
}

/* --- telling the room somebody is typing ------------------------------------------------------ */

/**
 * "Niklas is typing…" for everybody else in the room, the way RocketChat's own clients say it.
 *
 * Said when the text changes, repeated every few seconds while it keeps changing — the other clients
 * forget an indicator nobody renews — and taken back when it stops, when the box is emptied, when the
 * message goes and when the box goes. Aimed at the room and thread it was *said* in, because by the
 * time it is taken back the box may be showing another one.
 *
 * A correction is not typing a new message, and a reader with `view` cannot write here at all.
 */
const TYPING_REPEAT_MS = 4000;
const TYPING_IDLE_MS = 5000;
let typingIn: { roomId: string; threadId?: string } | undefined;
let typingSaid = 0;
let typingIdle: ReturnType<typeof setTimeout> | undefined;

function sayTyping(target: { roomId: string; threadId?: string }, on: boolean): void {
    void props.ctx
        .rpc({
            containerId: target.roomId,
            action: "typing",
            payload: { on, ...(target.threadId ? { threadId: target.threadId } : {}) }
        })
        .catch(() => undefined);
}

function typed(): void {
    if (correcting.value || props.ctx.permission.value === "view" || !text().trim()) {
        stopTyping();
        return;
    }
    const target = { roomId: props.roomId, ...(props.threadId ? { threadId: props.threadId } : {}) };
    if (typingIn && (typingIn.roomId !== target.roomId || typingIn.threadId !== target.threadId)) {
        stopTyping();
    }
    if (!typingIn || Date.now() - typingSaid >= TYPING_REPEAT_MS) {
        typingIn = target;
        typingSaid = Date.now();
        sayTyping(target, true);
    }
    clearTimeout(typingIdle);
    typingIdle = setTimeout(stopTyping, TYPING_IDLE_MS);
}

function stopTyping(): void {
    clearTimeout(typingIdle);
    typingIdle = undefined;
    if (typingIn) {
        sayTyping(typingIn, false);
        typingIn = undefined;
        typingSaid = 0;
    }
}

onBeforeUnmount(() => {
    stopTyping();
    release?.();
    clearTimeout(pendingLoad);
    clearTimeout(pendingLook);
    if (scheduled !== undefined) {
        cancelAnimationFrame(scheduled);
    }
    watchBox?.disconnect();
    stopChanges?.();
    void releaseDraft();
});

/**
 * What to call each container the draft points at, and where it lives — resolved by the editor's own
 * outbound helper, which also renders the embeds and stores the pictures against this room.
 */
async function send(typed?: string): Promise<void> {
    // A draft holding a form is the form: sending it is opening it, to be looked at and submitted.
    if (card.value && !correcting.value) {
        await openForm();
        return;
    }
    const body = text(typed);
    if (!body.trim() || sending.value) {
        return;
    }
    if (correcting.value) {
        await sendCorrection(body);
        return;
    }
    const current = draft.value;
    if (!current) {
        return;
    }
    // A command is run (ADR 0231).
    const command = commandIn(body, props.commands ?? []);
    if (command) {
        await runCommand(current, body);
        return;
    }
    // The message itself is what the others see next; an indicator still up beside it says "more".
    stopTyping();
    failure.value = "";
    /*
     * **The draft is the message from here** (ADR 0025). It leaves the box at once and the
     * conversation draws it, as written, with "Sending…" beside it; rendering its embeds, uploading
     * them and posting happen behind that row. The box is empty for the next thing before any of it
     * has started, which is what a chat is supposed to feel like and what it did not feel like while
     * a table was being photographed.
     */
    const entry = {
        draft: current,
        body,
        threadId: props.threadId ?? "",
        sending: { at: new Date().toISOString(), state: "sending" as const, messageIds: [] }
    };
    putOutgoing(props.roomId, entry);
    detach();
    drafts.value = drafts.value.filter((candidate) => candidate.id !== current.id);
    emit("sent");
    void deliver(
        props.ctx,
        { roomId: props.roomId, threadId: props.threadId ?? "", siteUrl: props.siteUrl, policy: policy.value },
        entry
    );
    // On a phone the keyboard went down with the editor that was sent, and focusing the new draft
    // brought it straight back up over the conversation the message just landed in. Sent is done;
    // the next message starts with a tap on the box, as it does in every phone's chat app.
    await start(!phoneShell());
}

/**
 * Runs the command on the draft's first line (ADR 0231). The service runs it as this account and
 * answers with what happened: a **form**, which opens over the room and is the whole of a draft — this
 * one, emptied, when the command was all it said, or a new one beside it, with the lines after the
 * command left here as a message (`rest`); a command that **ran** and is done, whose draft the service
 * has removed unless there were lines after it; or one that ran and only answered with words ("User
 * not found"), whose draft stays here to be corrected.
 */
async function runCommand(current: Container, body: string): Promise<void> {
    sending.value = true;
    failure.value = "";
    stopTyping();
    try {
        const answer = (await props.ctx.rpc({
            containerId: props.roomId,
            action: "runCommand",
            payload: { draftId: current.id, text: body, threadId: props.threadId ?? "" }
        })) as {
            form?: boolean;
            draftId?: string;
            rest?: boolean;
            ran?: boolean;
            kept?: boolean;
            said?: string[];
            surface?: string;
            refused?: string;
        } | null;
        if (answer?.refused) {
            failure.value = answer.refused;
            return;
        }
        if (answer?.said?.length) {
            props.ctx.ui.toast(answer.said.join("\n"), { kind: answer.kept ? "error" : "info" });
        }
        if (answer?.form) {
            const holder = answer.draftId ?? current.id;
            // The command line is used up — the service has taken it off the draft (`leaveText`), and
            // the editor follows the document. Not done here: this window may be gone by then.
            if (holder === current.id) {
                draftNow.value = await props.ctx.containers.get(current.id).catch(() => draftNow.value);
            } else {
                const made = await props.ctx.containers.get(holder).catch(() => undefined);
                if (made && !drafts.value.some((candidate) => candidate.id === made.id)) {
                    drafts.value = [...drafts.value, made];
                }
            }
            askForm(props.roomId, holder, formHost);
            return;
        }
        if (answer?.surface) {
            props.ctx.ui.toast("This app wants to open a window Note cannot show", {
                description: "Continue in RocketChat to finish what you started.",
                kind: "info"
            });
        }
        if (answer?.ran && answer.rest) {
            // The lines after the command stay; the service took the command off (`leaveText`).
            focusWhenReady();
            return;
        }
        if (answer?.ran && !answer.kept) {
            // Done, like a sent message: the draft is gone and the box is ready for the next thing.
            detach();
            drafts.value = drafts.value.filter((candidate) => candidate.id !== current.id);
            emit("sent");
            await start(!phoneShell());
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : "That command could not be run.";
    } finally {
        sending.value = false;
    }
}

/**
 * Opens the form this draft is — the card in the box, Enter, or Send. One the agent drafted is opened
 * by running its command, which is this person's gesture and not the agent's (ADR 0035).
 */
async function openForm(): Promise<void> {
    const current = draft.value;
    if (!current) {
        return;
    }
    if (heldForm.value) {
        askForm(props.roomId, current.id, formHost);
        return;
    }
    const drafted = draftedForm.value;
    if (drafted && !sending.value) {
        await runCommand(current, `/${drafted.command.command}${drafted.args ? ` ${drafted.args}` : ""}`);
    }
}

/** Throws the form away, and its draft with it: the card's delete button. */
async function deleteForm(): Promise<void> {
    const current = draft.value;
    if (!current || !card.value || sending.value) {
        return;
    }
    failure.value = "";
    try {
        await props.ctx.containers.remove(current.id);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : "Could not throw that form away.";
        return;
    }
    detach();
    drafts.value = drafts.value.filter((candidate) => candidate.id !== current.id);
    // The next draft in the room, if there is one; otherwise the empty box.
    await load();
    focusWhenReady();
}

function phoneShell(): boolean {
    return document.documentElement.hasAttribute("data-phone");
}

/**
 * A sent draft taken back into the box — "Edit" on a message that could not be sent. It stops being a
 * message on its way and is a draft again, attached here with its text as it was.
 */
async function take(draftId: string): Promise<void> {
    const container = await props.ctx.containers.get(draftId).catch(() => undefined);
    if (!container || container.deletedAt) {
        dropOutgoing(props.roomId, draftId);
        return;
    }
    const config = { ...((container.config as Record<string, unknown> | null) ?? {}) };
    // Taking `sending` away is also what stops the service: it reads the draft again before every
    // attempt, and a draft with no request on it is one it leaves alone.
    delete config.sending;
    let updated: Container;
    try {
        updated = await props.ctx.containers.update(draftId, { config });
    } catch (error) {
        // Said, rather than a button that does nothing: the usual reason is that it went in the
        // meantime, or that this machine cannot reach the server to say it is a draft again.
        props.ctx.ui.toast("Could not take that message back", {
            kind: "error",
            description: error instanceof Error ? error.message : String(error)
        });
        return;
    }
    dropOutgoing(props.roomId, draftId);
    await releaseDraft();
    drafts.value = [...drafts.value.filter((candidate) => candidate.id !== draftId), updated];
    await attach(updated);
    focusWhenReady();
}

/**
 * The same box, aimed at a message that already exists.
 *
 * Called on the **message** container rather than the room, which is what makes the platform's
 * permission check the right one — and there are deliberately no attachments in this path: an edit
 * rewrites the text of something already said, and a file added on second thoughts is a new message.
 * The syntax conversion is the same one the send path uses, because it is going to the same server.
 *
 * A refusal is shown and the box is *left as it is*, with the correction still in it. The usual
 * reason for one is the server's editing window having closed while it was being typed, and throwing
 * the rewrite away at that moment would be the worst possible response to it.
 */
async function sendCorrection(body: string): Promise<void> {
    const target = correcting.value;
    if (!target) {
        return;
    }
    sending.value = true;
    failure.value = "";
    try {
        // A message sent from Note shows what was written, embeds and all; RocketChat gets the words.
        const message = await props.ctx.containers.get(target.containerId).catch(() => undefined);
        const config = (message?.config as Record<string, unknown> | null) ?? {};
        const written = typeof config.written === "string";
        const outbound = written ? await textForEdit(props.ctx, props.siteUrl, body) : body;
        // On screen now, not when the mirror has read it back (`pending-edits.ts`) — which with no
        // network is whenever the desktop app's outbox gets to send it.
        intendEdit(target.containerId, {
            text: body,
            before: original,
            editedAt: typeof config.editedAt === "string" ? config.editedAt : ""
        });
        try {
            const answer = (await props.ctx.rpc({
                containerId: target.containerId,
                action: "edit",
                payload: { markdown: convert(outbound).trim(), ...(written ? { written: body } : {}) }
            })) as { queued?: boolean } | null;
            // `queued` is the desktop app's outbox holding it until there is a network (ADR 0042).
            editAnswered(target.containerId, answer?.queued ? "queued" : "delivered");
        } catch (error) {
            editAnswered(target.containerId, "failed");
            throw error;
        }
        correcting.value = undefined;
        original = "";
        // The message being written before the correction interrupted it comes back, as it does on
        // Escape: the correction was the detour, not the thing that replaced it.
        setText(stashed);
        stashed = "";
        emit("edited", target.containerId);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        sending.value = false;
    }
}
/**
 * What the ⋯ menu on each embedded card offers, and it is the same two facts the send negotiates
 * with: what this destination takes, and what that container can be.
 *
 * Handed to the editor rather than read by it, because the editor core has no platform handle — it is
 * used by the shell, by plugins and by the render service alike (`outbound-facet.ts`).
 */
/**
 * The upload policy in force. The prop, or the same defaults `readUploadPolicy` supplies — so a
 * composer mounted before the mirror has asked behaves like a stock RocketChat rather than like a
 * server with no rules at all.
 */
const policy = computed<UploadPolicy>(() => props.uploads ?? readUploadPolicy(undefined));

const outbound = computed(() => ({
    accepts: policy.value.allow,
    rejects: policy.value.deny,
    formatsFor: (id: string) => props.ctx.exports.formatsFor(id)
}));
</script>

<template>
    <!-- The shell keeps its floating chrome off this box (ADR 0016): the Send button is in the corner
         the agent's button wants, and used to be underneath it. The reservation is the *row* and not
         the bar around it (ADR 0016): the bar's padding is not a control, and clearing it as though it
         were put this composer's button ten pixels further from its content than every other one. -->
    <!-- Escape is caught on the way *down*, so it reaches this before the editor inside decides what
         Escape means to it. Only while a correction is open; otherwise the key is nobody's business
         here. -->
    <section
        class="relative px-4 pt-[0.6rem] pb-3"
        data-slot="chat-composer"
        :style="{ '--chat-draft-reserve': `${reserve}px` }"
        @keydown.escape.capture="cancelCorrection"
    >
        <p v-if="failure" class="mt-[0.4rem] px-4 text-destructive">{{ failure }}</p>

        <!-- **Inside the reservation**, which is why this wrapper exists at all.
             The shell's floating button clears the box this points at and sits just above it (ADR
             0016), so a line drawn *outside* it is a line the button lands on top of — and this
             one is right-aligned, in the corner the button wants. The reserved thing is therefore the
             island the composer draws, both rows of it, which is what ADR 0016 asks for anyway. The
             `ResizeObserver` on it catches the line appearing and disappearing for free. -->
        <div ref="box" class="chat-composer-row">
            <!-- What the box is doing, when it is doing something other than the obvious. The box
                 looks the same as ever while it holds a correction, so without this the only clue
                 that Enter will rewrite rather than post is that you remember pressing ↑. The
                 message it will rewrite is lit up in the transcript at the same time, which is the
                 half of this that says *which* one — so the words here can be few. -->
            <p
                v-if="correcting"
                class="mb-[0.3rem] flex items-center justify-end gap-[0.35rem] text-[0.75rem] text-muted-foreground"
                data-slot="composer-correcting"
            >
                <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
                    <path
                        d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                    />
                </svg>
                <span class="select-none">Correcting<span class="note-key-hint"> · Esc to cancel</span></span>
            </p>
            <!-- A command in the box (ADR 0231): that Enter runs it rather than posting it, and what it is. -->
            <p
                v-else-if="call && !card"
                class="mb-[0.3rem] flex items-center justify-end gap-[0.35rem] text-[0.75rem] text-muted-foreground"
                data-slot="composer-command"
            >
                <span class="truncate select-none"
                    ><span class="font-medium text-foreground">/{{ call.command.command }}</span
                    ><template v-if="call.command.description"> — {{ call.command.description }}</template
                    ><template v-if="call.rest"> · the lines after it stay a message</template
                    ><span class="note-key-hint">
                        · Enter {{ call.command.appId ? "opens its form" : "runs it" }}</span
                    ></span
                >
            </p>

            <div class="flex items-end gap-2">
                <div
                    ref="host"
                    class="note-focus-ring relative min-w-0 flex-1 rounded-lg border border-border bg-background [min-block-size:var(--chat-line)]"
                >
                    <!-- `note-composer` is the editor's own class for "this is a box, not a page": it
                     undoes the 40vh of scroll room a document reserves under its last line. -->
                    <!-- A draft holding a form **is** the form (ADR 0231): one card, never text beside it.
                         Open is what Enter and Send do too; delete throws the draft away. Padded on the
                         right for the strip of draft arrows that floats in this corner. -->
                    <div
                        v-if="card"
                        class="flex items-center gap-2 py-[0.3rem] pl-[0.65rem] [min-block-size:calc(var(--chat-line)-2px)]"
                        :style="{ paddingRight: `${stripWidth + 8}px` }"
                        data-slot="composer-form"
                    >
                        <svg
                            class="flex-none text-muted-foreground"
                            viewBox="0 0 24 24"
                            width="16"
                            height="16"
                            aria-hidden="true"
                        >
                            <path
                                d="M9 5h11M9 12h11M9 19h11M4 5h.01M4 12h.01M4 19h.01"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="2"
                                stroke-linecap="round"
                            />
                        </svg>
                        <button
                            type="button"
                            class="min-w-0 flex-1 cursor-pointer truncate rounded text-start text-[0.9rem] select-none"
                            data-testid="composer-open-form"
                            :title="`Open ${card.title}`"
                            @click="openForm"
                        >
                            <span class="font-medium">{{ card.title }}</span
                            ><span v-if="card.summary" class="text-muted-foreground"> · {{ card.summary }}</span>
                        </button>
                        <button
                            type="button"
                            class="flex-none cursor-pointer rounded-md px-2 py-[0.15rem] text-[0.8125rem] text-primary hover:bg-accent"
                            :disabled="sending"
                            @click="openForm"
                        >
                            Open
                        </button>
                        <button
                            type="button"
                            class="flex flex-none cursor-pointer items-center justify-center rounded-md p-[0.3rem] text-muted-foreground hover:bg-accent hover:text-destructive disabled:cursor-default disabled:opacity-40"
                            :disabled="sending || ctx.permission.value === 'view'"
                            aria-label="Delete this form"
                            data-tip="Delete this form"
                            data-testid="composer-delete-form"
                            @click="deleteForm"
                        >
                            <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
                                <path
                                    d="M4 7h16M10 11v6M14 11v6M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12M9 7V4h6v3"
                                    fill="none"
                                    stroke="currentColor"
                                    stroke-width="2"
                                    stroke-linecap="round"
                                    stroke-linejoin="round"
                                />
                            </svg>
                        </button>
                    </div>
                    <NoteEditor
                        v-else-if="handle"
                        ref="editor"
                        :key="editorKey"
                        :doc="handle.doc"
                        :presence="handle.presence"
                        :embed="embed"
                        :commands="commands"
                        :outbound="outbound"
                        :extensions="extensions"
                        class="note-composer"
                        :placeholder="placeholder ?? 'Write a message…'"
                    />
                    <!-- Before anybody has engaged: the same box, with nothing behind it. Clicking or
                     tabbing to it is what makes the draft, so a room that was only read stays a room
                     that was only read.

                     **Drawn exactly as the editor draws its placeholder** — `0.95rem × 1.65` and the
                     `0.45rem 0.65rem 0.45rem 1.6rem` inset from `.note-composer .cm-content` — because
                     the click swaps one for the other in place, and a hint that grows and jumps a rem
                     to the right on that click reads as two different boxes. Not disabled while the
                     draft is being made: a disabled button drops the focus, and the keys somebody is
                     already typing would go with it.

                     **Including the caret**, which is the half that was missing. Opening a room hands
                     this the focus without making anything (`focus`), so the box was lit up and ready
                     with nothing blinking in it — and a text box with no caret reads as one you have
                     to click before you can type, which is exactly what this one does not need. The
                     bar is `.chat-rest-caret` below. -->
                    <button
                        v-else
                        ref="rest"
                        class="flex w-full cursor-text items-start rounded-lg border-0 bg-transparent py-[0.45rem] pr-[0.65rem] pl-[1.6rem] text-start text-[0.95rem]/[1.65] text-muted-foreground disabled:cursor-default [min-block-size:calc(var(--chat-line)-2px)]"
                        type="button"
                        data-slot="composer-placeholder"
                        :disabled="ctx.permission.value === 'view'"
                        @click="begin"
                        @focus="engage"
                        @keydown="restKeydown"
                        @paste="pasteAhead"
                    >
                        <span class="chat-rest-caret" aria-hidden="true"></span>
                        {{ placeholder ?? "Write a message…" }}
                    </button>
                    <!-- Where a phone's keyboard types while the draft is being made (`begin`). Always
                         drawn, never shown: the editor has to take the focus from it before it goes, or
                         the keyboard drops between the two. -->
                    <textarea
                        ref="catcher"
                        class="chat-catcher"
                        tabindex="-1"
                        aria-hidden="true"
                        autocomplete="off"
                        data-slot="composer-catcher"
                    ></textarea>

                    <!-- Which of this room's unsent messages is in the box, and how to reach the others.

                         **In the corner of the box, over the text.** Above it, this was a row the
                         composer paid for whether or not it had anything to say: an empty box in a room
                         nobody had typed in stood two lines tall to carry a counter about drafts that
                         did not exist. Here it costs nothing until it is in the way, and `reserve`
                         above is the whole of "in the way" — the last line grown along far enough to
                         run under it, or a box that has started to scroll, where this stands still and
                         the text passes beneath it.

                         Arrows and a count when there is more than one draft. **+** only once
                         something has been written: a blank box is already the empty draft that button
                         would make, and offering it there is offering to do nothing twice. Hidden
                         while a correction is open, which is the one time this box is not aimed at a
                         draft at all.

                         `pointer-events` is off for the strip and on for its buttons, so the empty
                         space around them is still the text underneath — clicking to the right of the
                         last word must put the caret at the end of it, not on a piece of chrome. -->
                    <div
                        v-if="draft && !correcting"
                        ref="strip"
                        class="pointer-events-none absolute right-[0.45rem] bottom-[0.3rem] flex items-center gap-[0.1rem] rounded-md bg-background text-[0.75rem] text-muted-foreground"
                        data-slot="composer-drafts"
                    >
                        <template v-if="drafts.length > 1">
                            <button
                                class="pointer-events-auto flex cursor-pointer items-center justify-center rounded-[calc(var(--radius)-4px)] p-[0.15rem] hover:bg-accent hover:text-accent-foreground disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
                                type="button"
                                :disabled="position <= 0"
                                aria-label="The draft before this one"
                                data-testid="draft-previous"
                                @click="step(-1)"
                            >
                                <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                                    <path
                                        d="m15 5-7 7 7 7"
                                        fill="none"
                                        stroke="currentColor"
                                        stroke-width="2"
                                        stroke-linecap="round"
                                        stroke-linejoin="round"
                                    />
                                </svg>
                            </button>
                            <span class="px-[0.15rem] tabular-nums" data-testid="draft-position"
                                >{{ position + 1 }}/{{ drafts.length }}</span
                            >
                            <button
                                class="pointer-events-auto flex cursor-pointer items-center justify-center rounded-[calc(var(--radius)-4px)] p-[0.15rem] hover:bg-accent hover:text-accent-foreground disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
                                type="button"
                                :disabled="position < 0 || position >= drafts.length - 1"
                                aria-label="The draft after this one"
                                data-testid="draft-next"
                                @click="step(1)"
                            >
                                <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                                    <path
                                        d="m9 5 7 7-7 7"
                                        fill="none"
                                        stroke="currentColor"
                                        stroke-width="2"
                                        stroke-linecap="round"
                                        stroke-linejoin="round"
                                    />
                                </svg>
                            </button>
                        </template>
                        <button
                            v-if="(hasText || card) && ctx.permission.value !== 'view'"
                            class="pointer-events-auto ml-[0.2rem] flex cursor-pointer items-center justify-center rounded-[calc(var(--radius)-4px)] p-[0.15rem] hover:bg-accent hover:text-accent-foreground disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
                            type="button"
                            :disabled="starting || sending"
                            aria-label="Start another draft"
                            data-tip="Start another draft"
                            data-testid="draft-new"
                            @click="another()"
                        >
                            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                                <path
                                    d="M12 5v14M5 12h14"
                                    fill="none"
                                    stroke="currentColor"
                                    stroke-width="2"
                                    stroke-linecap="round"
                                />
                            </svg>
                        </button>
                    </div>
                </div>
                <!-- `send()` rather than `send`: the handler takes the text the *keystroke* carried, and
                 a click would hand it a MouseEvent instead. Reading the document is right here — the
                 button is pressed long after the typing. -->
                <button
                    class="flex flex-none cursor-pointer items-center justify-center rounded-lg border border-transparent bg-primary text-primary-foreground disabled:cursor-default disabled:opacity-45 [block-size:var(--chat-line)] [inline-size:var(--chat-line)]"
                    type="button"
                    :disabled="!canSend"
                    :aria-label="
                        correcting
                            ? 'Save the correction'
                            : card
                              ? 'Open the form'
                              : call
                                ? `Run /${call.command.command}`
                                : threadId
                                  ? 'Send the reply'
                                  : 'Send the message'
                    "
                    @click="send()"
                >
                    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                        <path
                            d="m3 3 18 9-18 9 4-9z"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linejoin="round"
                        />
                    </svg>
                </button>
            </div>
        </div>
    </section>
</template>

<style scoped>
/*
 * The caret in the box before there is an editor to draw one.
 *
 * Picking a room puts the focus here without creating a draft (`focus`), so what somebody saw was a
 * box wearing the focus ring with nothing in it: selected, and by every other sign in the product not
 * ready. The editor's own caret is not the browser's either — `drawSelection` blanks `caret-color`
 * and paints a `.cm-cursor` — so the honest stand-in for it is the same bar with the same rule behind
 * it: `border-left: 2px solid var(--foreground)` and `margin-left: -1px`, copied from
 * `editor-document/style.css`, and CodeMirror's own 1.2s `steps(1)` blink.
 *
 * `-1px` on each side so it costs no width: the text beside it must start at the same `1.6rem` it
 * starts at once the editor is there, or the click that swaps them moves the words it is next to.
 * Its height is the line box CodeMirror measures for prose at this size (`1.18em`), centred in the
 * line rather than offset from the top, so a different font cannot leave it hanging.
 *
 * Only while this has the focus, because that is the whole claim it makes.
 */
.chat-catcher {
    position: absolute;
    inset: 0;
    opacity: 0;
    pointer-events: none;
    resize: none;
    border: 0;
    padding: 0;
    /* At least 16px, or iOS zooms the page in to the box it focused. */
    font-size: 16px;
}

.chat-rest-caret {
    align-self: center;
    height: 1.18em;
    border-left: 2px solid var(--foreground, currentColor);
    margin-inline: -1px;
    visibility: hidden;
}

[data-slot="composer-placeholder"]:focus > .chat-rest-caret {
    visibility: visible;
    animation: 1.2s steps(1) infinite chat-rest-blink;
}

@keyframes chat-rest-blink {
    50% {
        opacity: 0;
    }
}
</style>
