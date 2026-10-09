import type { Reaction } from "./config";
import { shallowRef, triggerRef } from "vue";

/**
 * **A reaction is on screen the moment it is chosen**, and RocketChat catches up.
 *
 * A reaction used to appear only once the mirror had read it back: the service posts it, RocketChat
 * sends the message's new reaction map over the socket, the mirror writes it onto the message, and
 * the row redraws. Online that is half a second and nobody minded. With a poor connection it is the
 * whole of the request — which the desktop proxy gives two minutes before it calls the server gone —
 * and with none at all it is however long the outbox holds the call. A tap that does nothing for that
 * long reads as a tap that did not land, and the second tap takes the reaction away again.
 *
 * So what was asked for is kept here, per message and emoji, and laid over what the mirror says
 * ({@link withPending}) until the mirror says the same thing. The mirror stays the truth: an intent
 * it agrees with is dropped, and from then on it is the mirror's word that is drawn — including
 * somebody else's change a second later.
 *
 * Kept in memory, per window. A reload drops what has not been mirrored yet; the call itself is not
 * lost, and the chip arrives when it does.
 */

interface Intent {
    /** Whether this account wants to be among the people who reacted with it. */
    on: boolean;
    /** Who the mirror said had reacted with it when it was chosen ({@link whoReacted}). */
    was?: string;
    /** When the call came back answered, after which the mirror is given a while and no longer. */
    answered?: ReturnType<typeof setTimeout>;
}

/**
 * How long an answered reaction is drawn without the mirror agreeing.
 *
 * Normally the mirror agrees within a second and the intent is gone long before this. Past it, the
 * mirror is not going to say so — the message was deleted, somebody's other client took it back — and
 * drawing a reaction that is not there would be the worse of the two mistakes.
 */
export const UNMIRRORED_MS = 60_000;

/** containerId → emoji → intent. */
const intents = shallowRef(new Map<string, Map<string, Intent>>());

/**
 * A reaction chosen: drawn from now on, until the mirror agrees, the mirror's reaction moves, or the
 * call fails. `mirrored` is what the row drew when it was chosen.
 */
export function intendReaction(containerId: string, emoji: string, on: boolean, mirrored?: Reaction[]): void {
    const held = intents.value.get(containerId) ?? new Map<string, Intent>();
    clearTimeout(held.get(emoji)?.answered);
    held.set(emoji, mirrored ? { on, was: whoReacted(mirrored, emoji) } : { on });
    intents.value.set(containerId, held);
    triggerRef(intents);
}

/**
 * How the call went. `queued` keeps the intent for as long as the outbox holds the call; `delivered`
 * gives the mirror {@link UNMIRRORED_MS} to catch up; `failed` takes it off screen at once.
 */
export function reactionAnswered(containerId: string, emoji: string, outcome: "delivered" | "queued" | "failed"): void {
    const intent = intents.value.get(containerId)?.get(emoji);
    if (!intent || outcome === "queued") {
        return;
    }
    if (outcome === "failed") {
        forget(containerId, emoji);
        return;
    }
    clearTimeout(intent.answered);
    intent.answered = setTimeout(() => forget(containerId, emoji), UNMIRRORED_MS);
}

/**
 * What to draw: the mirrored reactions with this account's intents laid over them. An intent the
 * mirror already agrees with is let go of here, which is the one moment that is known.
 */
export function withPending(containerId: string, mirrored: Reaction[], self: string): Reaction[] {
    const held = intents.value.get(containerId);
    if (!held || held.size === 0 || !self) {
        return mirrored;
    }
    const { drawn, agreed } = overlay(mirrored, held, self);
    if (agreed.length > 0) {
        // Not in this turn: this is called while drawing, and a write to what is being read would
        // draw it again for nothing.
        queueMicrotask(() => agreed.forEach((emoji) => forget(containerId, emoji)));
    }
    return drawn;
}

/**
 * The overlay itself, pure. Adding puts this account at the end of the people who reacted, or makes a
 * chip at the end of the row for an emoji nobody had used; taking away removes it, and the chip with
 * it when nobody is left.
 *
 * **An emoji whose people the mirror has changed since it was chosen is the mirror's again**, whether
 * or not this account is among them by the name `self` gives. That name is the one thing here that can
 * be wrong — an account renamed since it was added is listed under its new handle while a stale
 * `selfUsername` still says the old one — and then "agrees" never came, and the chip drew the account
 * twice, once by each name, for the minute {@link UNMIRRORED_MS} allows (2026-10-09). The mirror
 * moving after the call is the mirror answering it.
 */
export function overlay(
    mirrored: Reaction[],
    held: ReadonlyMap<string, { on: boolean; was?: string }>,
    self: string
): { drawn: Reaction[]; agreed: string[] } {
    const agreed: string[] = [];
    const drawn = mirrored.map((reaction) => ({ ...reaction, usernames: [...reaction.usernames] }));
    for (const [emoji, intent] of held) {
        const at = drawn.findIndex((reaction) => reaction.emoji === emoji);
        const mine = at !== -1 && drawn[at]!.usernames.includes(self);
        const moved = intent.was !== undefined && whoReacted(mirrored, emoji) !== intent.was;
        if (mine === intent.on || moved) {
            agreed.push(emoji);
            continue;
        }
        if (intent.on) {
            if (at === -1) {
                drawn.push({ emoji, usernames: [self] });
            } else {
                drawn[at]!.usernames.push(self);
            }
        } else {
            drawn[at]!.usernames = drawn[at]!.usernames.filter((username) => username !== self);
        }
    }
    return { drawn: drawn.filter((reaction) => reaction.usernames.length > 0), agreed };
}

/** Who the mirror lists for one emoji, as one comparable string. */
function whoReacted(mirrored: Reaction[], emoji: string): string {
    return JSON.stringify(mirrored.find((reaction) => reaction.emoji === emoji)?.usernames ?? []);
}

function forget(containerId: string, emoji: string): void {
    const held = intents.value.get(containerId);
    const intent = held?.get(emoji);
    if (!held || !intent) {
        return;
    }
    clearTimeout(intent.answered);
    held.delete(emoji);
    if (held.size === 0) {
        intents.value.delete(containerId);
    }
    triggerRef(intents);
}
