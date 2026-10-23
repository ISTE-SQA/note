import { openMark } from "@/lib/open-trace";

/**
 * Reads in flight, by the exact question, so that two asking at once are one request (ADR 0135).
 *
 * Opening a chat server mounts the rail, the conversation and the people beside it, and each lists
 * the same folders as it mounts — the same question, three times, in the same moment. Nothing is
 * kept once the answer is in: a read after it is a new question, answered by whoever holds the data
 * now (the desktop copy, or the server), and it is the push that says when asking again is worth it.
 */
const inFlight = new Map<string, Promise<unknown>>();

/**
 * Answers `question` with the read already in flight for it, or starts `read`.
 *
 * Each caller is handed its own `copy` of the answer, because a caller may sort or splice what it is
 * given and the next one must not see that.
 */
export function sharedRead<T>(question: string, read: () => Promise<T>, copy: (value: T) => T): Promise<T> {
    let running = inFlight.get(question) as Promise<T> | undefined;
    if (!running) {
        running = read().finally(() => {
            if (inFlight.get(question) === running) {
                inFlight.delete(question);
            }
        });
        inFlight.set(question, running);
    }
    return running.then(copy);
}

/**
 * Lets go of every read in flight whose question starts with `prefix`, so the next caller asks anew.
 *
 * A read already sent cannot see a change that is pushed while it is out, and handing that read to a
 * view that is re-reading *because of* the push is how the chat rail stayed in its old order after a
 * burst of messages: its second listing joined the first, whose answer predated the change, and no
 * further push came to correct it. Whoever is already waiting still gets the old answer — and has a
 * push of its own coming to tell it to read again.
 */
export function forgetReads(prefix: string): void {
    for (const question of [...inFlight.keys()]) {
        if (question.startsWith(prefix)) {
            inFlight.delete(question);
            // The next caller asks anew, beside the read already out. An open the phone exported
            // showed the same level listed twice at once, and this is one of the ways that happens.
            openMark("read in flight let go", question);
        }
    }
}
