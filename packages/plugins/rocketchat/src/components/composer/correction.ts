/**
 * Correcting what was just said: the composer's box, aimed for a while at a message that already exists.
 *
 * A module of its own because it is a mode with state of its own — which message, what it said, what
 * the box held before — and a send path of its own, the edit; the box lends it the document and the
 * caret and otherwise does not know it is there.
 */

import { nextTick, shallowRef, type Ref, type ShallowRef } from "vue";
import type { ContainerContext, DocumentHandle } from "@note/plugin-api";
import { convert } from "../../lib/outbound";
import { textForEdit } from "../../lib/outgoing";
import { editAnswered, intendEdit } from "../../lib/pending-edits";

/** What a correction reads of the composer's props, at the moment it acts. */
interface CorrectionProps {
    ctx: ContainerContext;
    correctable?: () => { containerId: string } | undefined;
    siteUrl?: string;
}

/** What a correction borrows of the box: its document, its flags and the steps it shares. */
interface CorrectionBox {
    handle: ShallowRef<DocumentHandle | undefined>;
    sending: Ref<boolean>;
    failure: Ref<string>;
    /** What is in the box. */
    text(): string;
    /** Replaces everything in the box, as one splice. */
    setText(value: string): void;
    /** Makes the draft, as clicking the box does. */
    begin(): Promise<void>;
    /** Puts the caret in the box once the editor is there. */
    focusWhenReady(): void;
    /** A correction was saved. */
    edited(containerId: string): void;
}

interface CorrectionState {
    props: Readonly<CorrectionProps>;
    box: CorrectionBox;
    correcting: ShallowRef<{ containerId: string } | undefined>;
    /**
     * What was in the box before a correction took it over, put back when the correction ends.
     *
     * ↑ needs none of this — it is only offered when the box is empty. The menu is the reason: it can be
     * used halfway through writing something else, and a gesture that silently threw away a half-written
     * message would be a gesture nobody uses twice. Kept as text rather than as a document, because it
     * goes back in through the same one-splice replacement everything else here uses.
     */
    stashed: string;
    /**
     * The message's text as it was when the correction took it over — what the row above is drawing.
     * Handed to `pending-edits.ts` on save, because the row goes on drawing the correction until the
     * mirror's text has moved off this.
     */
    original: string;
}

/**
 * Takes the offer, if there is one. Answers whether it did — `editOnUp` hands the key back when not,
 * so ↑ in a box with nothing to correct is ↑ in an empty document, which does nothing.
 */
function correct(state: CorrectionState): boolean {
    const offer = state.props.correctable?.();
    if (!offer || state.correcting.value || !state.box.handle.value || state.props.ctx.permission.value === "view") {
        return false;
    }
    // The key is taken now and the text arrives in a moment: `editOnUp` needs a synchronous yes or no,
    // and the *answer* — is there a message of mine the server would still take — is synchronous. Only
    // its text is a fetch, and it is fetched rather than taken from the transcript because a message
    // sent seconds ago is one the transcript may not have read yet.
    void startCorrection(state, offer.containerId);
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
async function startCorrection(state: CorrectionState, containerId: string): Promise<void> {
    if (state.props.ctx.permission.value === "view" || state.correcting.value?.containerId === containerId) {
        return;
    }
    if (!state.box.handle.value) {
        await state.box.begin();
    }
    if (!state.box.handle.value) {
        return;
    }
    // Only the *draft* is stashed. Switching straight from one correction to another must not put
    // somebody's last message where their unsent one was.
    if (!state.correcting.value) {
        state.stashed = state.box.text();
    }
    state.correcting.value = { containerId };
    void fill(state, containerId);
}

async function fill(state: CorrectionState, containerId: string): Promise<void> {
    const markdown = await state.props.ctx.containers
        .contents([containerId])
        .then((texts) => texts.get(containerId) ?? "")
        // A message whose text cannot be read is a correction that would rewrite it to nothing, so
        // the box stays empty and Enter — which needs something in it — does nothing.
        .catch(() => "");
    // Still the same correction: ↑, then Escape, then a fetch landing late must not refill the box.
    if (state.correcting.value?.containerId !== containerId) {
        return;
    }
    state.original = markdown;
    state.box.setText(markdown);
    await nextTick();
    state.box.focusWhenReady();
}

/** Escape puts it back — the message as it was, and whatever was in the box before it. */
function cancelCorrection(state: CorrectionState): void {
    if (!state.correcting.value) {
        return;
    }
    state.correcting.value = undefined;
    state.box.setText(state.stashed);
    state.stashed = "";
    void nextTick(() => state.box.focusWhenReady());
}

/**
 * ↑ on the box before it has become an editor.
 *
 * A room that has only been read has no draft and therefore no editor to bind a keymap to — the
 * placeholder is a `<button>`, and this is its half of the same gesture. Engaging first is exactly
 * what clicking does, so the draft that gets made is the one that would have been made anyway.
 */
async function correctFromRest(state: CorrectionState): Promise<void> {
    const offer = state.props.correctable?.();
    if (offer) {
        await startCorrection(state, offer.containerId);
    }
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
async function sendCorrection(state: CorrectionState, body: string): Promise<void> {
    const target = state.correcting.value;
    if (!target) {
        return;
    }
    state.box.sending.value = true;
    state.box.failure.value = "";
    try {
        // A message sent from Note shows what was written, embeds and all; RocketChat gets the words.
        const message = await state.props.ctx.containers.get(target.containerId).catch(() => undefined);
        const config = (message?.config as Record<string, unknown> | null) ?? {};
        const written = typeof config.written === "string";
        const outbound = written ? await textForEdit(state.props.ctx, state.props.siteUrl, body) : body;
        // On screen now, not when the mirror has read it back (`pending-edits.ts`) — which with no
        // network is whenever the desktop app's outbox gets to send it.
        intendEdit(target.containerId, {
            text: body,
            before: state.original,
            editedAt: typeof config.editedAt === "string" ? config.editedAt : ""
        });
        try {
            const answer = (await state.props.ctx.rpc({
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
        state.correcting.value = undefined;
        state.original = "";
        // The message being written before the correction interrupted it comes back, as it does on
        // Escape: the correction was the detour, not the thing that replaced it.
        state.box.setText(state.stashed);
        state.stashed = "";
        state.box.edited(target.containerId);
    } catch (error) {
        state.box.failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        state.box.sending.value = false;
    }
}

/** What the composer holds of a correction: the message it aims at, and the gestures in and out. */
interface Correction {
    correcting: ShallowRef<{ containerId: string } | undefined>;
    correct(): boolean;
    startCorrection(containerId: string): Promise<void>;
    cancelCorrection(): void;
    correctFromRest(): Promise<void>;
    sendCorrection(body: string): Promise<void>;
    /** Lets go of a correction without a word: the draft went, or the room changed. */
    forgetCorrection(): void;
}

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
export function useCorrection(props: Readonly<CorrectionProps>, box: CorrectionBox): Correction {
    const state: CorrectionState = {
        props,
        box,
        correcting: shallowRef<{ containerId: string }>(),
        stashed: "",
        original: ""
    };
    return {
        correcting: state.correcting,
        correct: () => correct(state),
        startCorrection: (containerId) => startCorrection(state, containerId),
        cancelCorrection: () => cancelCorrection(state),
        correctFromRest: () => correctFromRest(state),
        sendCorrection: (body) => sendCorrection(state, body),
        forgetCorrection: () => {
            state.correcting.value = undefined;
            state.stashed = "";
        }
    };
}
