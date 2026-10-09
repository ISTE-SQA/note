import { shallowRef, triggerRef } from "vue";

/**
 * **A correction is on screen the moment it is saved**, and RocketChat catches up.
 *
 * The same shape as `pending-reactions.ts`, for the same reason. A saved correction used to reach the
 * row only once the mirror had read the message back: online that is the length of the `edit` call,
 * which reads the room back before it answers, and nobody minded. With a poor connection it is the
 * whole of the request, and on the desktop app with none at all it is however long the outbox holds
 * the call — and in all that time the box had already let go of the new words while the row above it
 * went on saying the old ones, which reads as a correction that was lost.
 *
 * So what was saved is kept here, per message, and drawn instead of the mirror's text until the
 * mirror says something new. The mirror stays the truth: as soon as it has written an edit *and* the
 * text the row draws has moved off what it was before, the intent is let go of and from then on the
 * mirror's words are drawn — which, for a message RocketChat formatted differently from how it was
 * typed, are RocketChat's.
 *
 * Kept in memory, per window. A reload drops what has not been mirrored yet; the call itself is not
 * lost (the outbox has it), and the new text arrives when it does.
 */

export interface EditIntent {
    /** What the row draws until the mirror catches up: the correction as it was written. */
    text: string;
    /** The text the row drew before — the mirror's, which moving off is half of agreeing. */
    before: string;
    /** The mirror's `editedAt` at the moment of saving. A different one is the other half. */
    editedAt: string;
    /** When it was saved, which is what the row's "edited" says until the mirror's own stamp is in. */
    at: string;
    /** `sending` until the call is answered, `queued` while the desktop app's outbox holds it. */
    state: "sending" | "queued" | "delivered";
    /** Started when the call was answered, after which the mirror is given a while and no longer. */
    answered?: ReturnType<typeof setTimeout>;
}

/**
 * How long a delivered correction is drawn without the mirror agreeing.
 *
 * Normally the mirror agrees before the call even returns, because the service reads the room back
 * first. Past this the mirror is not going to say so — the message was deleted, or the server took the
 * edit and the read-back missed it — and drawing words that are not upstream would be the worse of the
 * two mistakes.
 */
export const UNMIRRORED_MS = 60_000;

/** containerId → what was saved. One per message: a second correction replaces the first. */
const intents = shallowRef(new Map<string, EditIntent>());

/** A correction saved: drawn from now on, until the mirror agrees or the call fails. */
export function intendEdit(containerId: string, change: { text: string; before: string; editedAt: string }): void {
    clearTimeout(intents.value.get(containerId)?.answered);
    intents.value.set(containerId, { ...change, at: new Date().toISOString(), state: "sending" });
    triggerRef(intents);
}

/**
 * How the call went. `queued` keeps the intent for as long as the outbox holds the call; `delivered`
 * gives the mirror {@link UNMIRRORED_MS} to catch up; `failed` takes it off screen at once — the box
 * still holds the correction, and says why, so nothing is lost by the row going back.
 */
export function editAnswered(containerId: string, outcome: "delivered" | "queued" | "failed"): void {
    const intent = intents.value.get(containerId);
    if (!intent) {
        return;
    }
    if (outcome === "failed") {
        forget(containerId);
        return;
    }
    intent.state = outcome;
    if (outcome === "delivered") {
        clearTimeout(intent.answered);
        intent.answered = setTimeout(() => forget(containerId), UNMIRRORED_MS);
    }
    triggerRef(intents);
}

/**
 * Whether the mirror has caught up with this intent, pure: it has stamped an edit the intent did not
 * know about **and** the text drawn is no longer the old one — or it already says exactly what was
 * saved. Both halves of the first, because the mirror writes the stamp and the transcript reads the
 * words a moment apart, and letting go on the stamp alone flashed the old words back in between.
 */
export function agrees(
    intent: Pick<EditIntent, "text" | "before" | "editedAt">,
    body: string,
    editedAt: string
): boolean {
    if (body === intent.text) {
        return true;
    }
    return editedAt !== intent.editedAt && body !== intent.before;
}

/**
 * What to draw for this message: the saved correction while it is pending, or `undefined` for the
 * mirror's own. An intent the mirror agrees with is let go of here, which is the one moment that is
 * known.
 */
export function pendingEdit(containerId: string, body: string, editedAt: string): EditIntent | undefined {
    const intent = intents.value.get(containerId);
    if (!intent) {
        return undefined;
    }
    if (agrees(intent, body, editedAt)) {
        // Not in this turn: this is called while drawing, and a write to what is being read would
        // draw it again for nothing.
        queueMicrotask(() => {
            if (intents.value.get(containerId) === intent) {
                forget(containerId);
            }
        });
        return undefined;
    }
    return intent;
}

function forget(containerId: string): void {
    const intent = intents.value.get(containerId);
    if (!intent) {
        return;
    }
    clearTimeout(intent.answered);
    intents.value.delete(containerId);
    triggerRef(intents);
}
