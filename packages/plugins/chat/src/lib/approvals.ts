import { logger, platform } from "./context.js";
import { turnResuming } from "./state.js";
import type { ApprovalAnswer, ApprovalRequest } from "@note/protocol";
import type { PluginContext } from "@note/plugin-api";
import { computed, ref, toValue, type ComputedRef, type MaybeRefOrGetter, type Ref } from "vue";

/**
 * The questions a turn in *this* conversation has stopped on (ADR 0035).
 *
 * ### Why the chat holds these at all
 *
 * It did not. ADR 0035 put approvals in the shell and drew them as one modal over everything, and the
 * argument was sound at the time: an approval is addressed to a **person**, not to a conversation,
 * and a workflow raised one with no conversation anywhere near it. A dialog was the only surface that
 * could be sure of reaching the person, because there was no other place the question was guaranteed
 * to fit.
 *
 * ADR 0035 took the other half of that away. A `confirm` step in a graph now runs — it was approved
 * by being drawn — so the only thing that still asks with no chat behind it is the `ask` node, which
 * is somebody having explicitly drawn "put this to me". Everything else that asks is a tool call in a
 * turn somebody is watching, and for those the modal was the wrong shape twice over: it covered the
 * transcript that says *why* the call is being made, and it made a question about one sentence of one
 * conversation feel like a question about the application.
 *
 * So a request that names a chat is drawn **in that chat**, on the rail, where the turn stopped. The
 * shell keeps the dialog for the ones with no chat to draw them in.
 *
 * ### Held here rather than per session
 *
 * A request arrives for a conversation this window may not have loaded, and it must not be dropped on
 * the way: the turn behind it is blocked, and a question nobody can see is how a blocked turn becomes
 * "the agent stopped". One list, filtered per chat when a view asks.
 */
const pending: Ref<ApprovalRequest[]> = ref([]);

/**
 * What is waiting in one conversation, oldest first — the order they were asked in.
 *
 * The id is taken as a source rather than a value: a view is reused when the tab is pointed at
 * another chat (`ChatView` watches `chatId` and reloads rather than remounting), and a list captured
 * at setup would go on showing the first conversation's questions in the second one.
 */
export function approvalsFor(chatId: MaybeRefOrGetter<string>): ComputedRef<ApprovalRequest[]> {
    return computed(() => pending.value.filter((request) => request.chatId === toValue(chatId)));
}

/**
 * Answers one, over the same channel the request came in on.
 *
 * Removed optimistically. The server confirms with `approvalAnswered`, and a second window that
 * answered first sends the same frame — which is why the service ignores an id it has already settled
 * rather than reporting it as an error.
 */
export function answerApproval(requestId: string, answer: ApprovalAnswer): void {
    settle(requestId);
    platform().core.channel("agent").send({ type: "agentApprove", requestId, answer });
}

/**
 * One question leaves the queue, and the conversation it stopped is told the turn is moving again.
 *
 * Both halves matter and only the first is obvious. The turn is parked on this question, so the
 * moment it is answered — here, or in another window, or by the ten-minute sweep — the transcript
 * should stop saying it is waiting. The server says so authoritatively a moment later with a
 * `resumed` event; this is what stands between the click and the frame.
 */
function settle(requestId: string): void {
    const request = pending.value.find((held) => held.id === requestId);
    pending.value = pending.value.filter((held) => held.id !== requestId);
    if (request?.chatId) {
        turnResuming(request.chatId);
    }
}

/**
 * What is outstanding, from the server.
 *
 * The push only reaches sockets that were listening when it happened, so a window opened, reloaded or
 * unsuspended after the fact has no other way to learn that a turn is blocked. The symptom otherwise
 * is a conversation that appears to have stopped, with the answer in another tab.
 */
async function refresh(): Promise<void> {
    try {
        pending.value = await platform().core.request<ApprovalRequest[]>("/api/agent/approvals");
    } catch (error) {
        logger.debug("could not load pending approvals", error);
    }
}

/** Subscribes to the questions. Returns the unsubscribe, like everything else the plugin registers. */
export function listenForApprovals(ctx: PluginContext): () => void {
    const channel = ctx.core.channel("agent");
    const stopChannel = channel.on((message) => {
        if (message.type === "approvalRequested") {
            const request = message.request as ApprovalRequest;
            // Appended rather than replacing: a turn can stop twice, and a second window is watching
            // the same queue. Ids are unique, so a duplicate push (a reconnect racing the fetch) is
            // dropped.
            if (!pending.value.some((existing) => existing.id === request.id)) {
                pending.value = [...pending.value, request];
            }
            return;
        }
        if (message.type === "approvalAnswered") {
            settle(String(message.requestId));
        }
    });
    // `shell.reconnected` fires on the first connect too — but only to whoever is listening then, and
    // this plugin is usually activated after the socket is already up (a reload, opening a
    // conversation). Without a load of its own a turn parked on a question said "Waiting for you to
    // answer" with no question to answer anywhere in the window.
    const stopReconnect = ctx.events.on("shell.reconnected", () => void refresh());
    void refresh();
    return () => {
        stopChannel();
        stopReconnect();
    };
}
