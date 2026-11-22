/**
 * The prompt a conversation holds for want of a server, kept in this browser across reloads — the
 * offline half of sending (see `dispatch` and `drain` in `state.ts`).
 *
 * Its own module because it is storage, not conversation: what it keeps and where, and nothing about
 * when a held prompt goes.
 */

/**
 * A prompt written with no server, kept until there is one.
 *
 * **Why this is not the outbox.** The desktop app's outbox (ADR 0042) replays *HTTP requests*, and a
 * prompt is not one: `agentSend` is a socket frame, because a turn has to stream and a request that
 * returns once cannot. So the queue for this lives here, in the plugin that owns the conversation.
 *
 * It is not the socket's own queue either, though that would nearly work — {@link Connection.send}
 * holds frames while the socket is down and flushes them on `welcome`, which is why a prompt written
 * offline already reached the agent on reconnect *within one session*. What it cannot survive is a
 * reload or a restart, which is most of what "offline" means to somebody who closed a laptop. Two
 * queues would then double-send, so this one is the only one: nothing goes to the socket until there
 * is a socket to go to.
 *
 * In `localStorage` because it is a fact about this browser and this machine rather than about the
 * account — the same reasoning as the offline setting and the what-changed record — and keyed by chat
 * so that two conversations do not overwrite each other's waiting prompt.
 */
export interface UnsentPrompt {
    userNodeId: string;
    agentNodeId: string;
    parentId: string | null;
    text: string;
    model?: string;
    context: string[];
    writtenAt: string;
}

const unsentPrefix = "note.agent.unsent";

/** The `localStorage` key a chat's unsent prompt is kept under. */
function unsentKey(chatId: string): string {
    return `${unsentPrefix}.${chatId}`;
}

/** The prompt a chat is holding, if this browser has one. */
export function readUnsent(chatId: string): UnsentPrompt | undefined {
    try {
        const held = localStorage.getItem(unsentKey(chatId));
        return held ? (JSON.parse(held) as UnsentPrompt) : undefined;
    } catch {
        // A private window, cleared site data, a policy. The cost is one prompt not restored, which is
        // strictly better than a throw on the way into a conversation.
        return undefined;
    }
}

/** Keeps a chat's unsent prompt, or forgets it when given none. */
export function writeUnsent(chatId: string, prompt: UnsentPrompt | undefined): void {
    try {
        if (prompt) {
            localStorage.setItem(unsentKey(chatId), JSON.stringify(prompt));
        } else {
            localStorage.removeItem(unsentKey(chatId));
        }
    } catch {
        // Full, or refused. It still goes on reconnect within this session; only the restart survives
        // it, and there is nothing useful to tell somebody about that here.
    }
}
