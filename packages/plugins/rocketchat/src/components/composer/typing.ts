/**
 * Telling the room somebody is typing, for the composer.
 *
 * A module of its own because it is a small protocol with a clock of its own — said, renewed, taken
 * back — and shares nothing with the box but the question whether there is anything to announce.
 */

import type { ContainerContext } from "@note/plugin-api";

const TYPING_REPEAT_MS = 4000;
const TYPING_IDLE_MS = 5000;

/** Where an indicator was said: the room, and the thread when it was said in one. */
interface TypingTarget {
    roomId: string;
    threadId?: string;
}

/** What the indicator reads of the composer's props, at the moment it speaks. */
interface TypingProps {
    ctx: ContainerContext;
    roomId: string;
    threadId?: string;
}

/** The indicator's clock: where it was last said, when, and the timer that takes it back. */
interface TypingState {
    props: Readonly<TypingProps>;
    quiet: () => boolean;
    typingIn: TypingTarget | undefined;
    typingSaid: number;
    typingIdle: ReturnType<typeof setTimeout> | undefined;
}

function sayTyping(state: TypingState, target: TypingTarget, on: boolean): void {
    void state.props.ctx
        .rpc({
            containerId: target.roomId,
            action: "typing",
            payload: { on, ...(target.threadId ? { threadId: target.threadId } : {}) }
        })
        // best-effort: said again within seconds while typing goes on, and RocketChat times it out.
        .catch(() => undefined);
}

function typed(state: TypingState): void {
    if (state.quiet()) {
        stopTyping(state);
        return;
    }
    const props = state.props;
    const target = { roomId: props.roomId, ...(props.threadId ? { threadId: props.threadId } : {}) };
    if (state.typingIn && (state.typingIn.roomId !== target.roomId || state.typingIn.threadId !== target.threadId)) {
        stopTyping(state);
    }
    if (!state.typingIn || Date.now() - state.typingSaid >= TYPING_REPEAT_MS) {
        state.typingIn = target;
        state.typingSaid = Date.now();
        sayTyping(state, target, true);
    }
    clearTimeout(state.typingIdle);
    state.typingIdle = setTimeout(() => stopTyping(state), TYPING_IDLE_MS);
}

function stopTyping(state: TypingState): void {
    clearTimeout(state.typingIdle);
    state.typingIdle = undefined;
    if (state.typingIn) {
        sayTyping(state, state.typingIn, false);
        state.typingIn = undefined;
        state.typingSaid = 0;
    }
}

/**
 * "Niklas is typing…" for everybody else in the room, the way RocketChat's own clients say it.
 *
 * Said when the text changes, repeated every few seconds while it keeps changing — the other clients
 * forget an indicator nobody renews — and taken back when it stops, when the box is emptied, when the
 * message goes and when the box goes. Aimed at the room and thread it was *said* in, because by the
 * time it is taken back the box may be showing another one.
 *
 * A correction is not typing a new message, and a reader with `view` cannot write here at all.
 *
 * `typed` is called on every local change and says or renews the indicator unless `quiet` answers
 * that there is nothing to announce, in which case it takes it back; `stopTyping` takes it back.
 */
export function typingIndicator(
    props: Readonly<TypingProps>,
    quiet: () => boolean
): { typed(): void; stopTyping(): void } {
    const state: TypingState = { props, quiet, typingIn: undefined, typingSaid: 0, typingIdle: undefined };
    return { typed: () => typed(state), stopTyping: () => stopTyping(state) };
}
