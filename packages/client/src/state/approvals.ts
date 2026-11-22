import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
import { api, authStatus } from "@/state/auth";
import type { ApprovalAnswer, ApprovalRequest } from "@note/protocol";
import { computed, ref, watch, type ComputedRef, type Ref } from "vue";

/**
 * What is waiting for a person to say yes (ADR 0035, ADR 0037).
 *
 * **The questions with no conversation to draw them in**, and since ADR 0035 that is all this is for.
 *
 * ADR 0035 gave every approval to the shell, on the argument that one is addressed to the *person*
 * rather than to a chat: the job behind it is blocked wherever they happen to be looking, and a
 * workflow raised one with no chat anywhere near it. Both halves were true and only one still is.
 * ADR 0035 stopped a graph's operate steps from asking — a step somebody drew, wired and switched on
 * is approved in advance — so what is left asking is a tool call in a turn somebody is watching, and
 * the chat plugin draws those on the turn's own rail, over the transcript that explains them
 * (`plugins/chat/src/lib/approvals.ts`).
 *
 * What still arrives with nowhere to go is the **`ask` node**: somebody drew "put this to me" into a
 * graph that runs on a schedule, and there is no conversation to put it in. That is what the dialog
 * is for now, and it is the reason this state is still the shell's.
 *
 * The list holds everything the socket says — filtering here rather than at the server, because the
 * server is answering the same question for both readers and neither wants a second route. The rest
 * queue behind the first, because two questions on screen at once is two questions nobody reads.
 */
export const pendingApprovals: Ref<ApprovalRequest[]> = ref([]);

/**
 * The one being asked, of the ones the shell is responsible for.
 *
 * `chatId === null` is the whole filter, and it is the same field ADR 0037 called expensive to get
 * wrong. A request that names a chat belongs to that chat's transcript; showing it here as well would
 * be the same question in two places, one of which covers the other.
 */
export const currentApproval: ComputedRef<ApprovalRequest | undefined> = computed(() =>
    pendingApprovals.value.find((request) => request.chatId === null)
);

/**
 * Answers an approval over the socket and removes it from {@link pendingApprovals} straight away, without
 * waiting for the server's `approvalAnswered`.
 */
export function answerApproval(requestId: string, answer: ApprovalAnswer): void {
    // Removed optimistically. The server confirms with `approvalAnswered`, and a second window that
    // answered first sends the same frame — which is why the service ignores an id it has settled
    // rather than reporting it as an error.
    pendingApprovals.value = pendingApprovals.value.filter((request) => request.id !== requestId);
    connection.send({ channel: "agent", type: "agentApprove", requestId, answer });
}

/**
 * What is outstanding, from the server.
 *
 * Called on connect, because an approval is pushed over the socket and a window that was opened,
 * reloaded or unsuspended after the push has no other way to learn that a turn is blocked on it. The
 * symptom otherwise is a conversation that appears to have stopped, with the answer in another tab.
 */
export function refreshApprovals(): Promise<void> {
    // One in flight at a time (2026-11-21): reconnects in quick succession each asked again.
    approvalsLoad ??= (async () => {
        try {
            pendingApprovals.value = await api.pendingApprovals();
        } catch (error) {
            logger.debug("could not load pending approvals", error);
        } finally {
            approvalsLoad = undefined;
        }
    })();
    return approvalsLoad;
}

let approvalsLoad: Promise<void> | undefined;

/**
 * A socket that has just come up may be joining a turn that is already blocked on a question.
 *
 * Watched rather than called once at startup, because the interesting case is the *reconnect*: a
 * laptop that slept through the request, a tab restored an hour later, a second window opened after
 * the fact. The push only reaches sockets that were listening when it happened; this closes the gap.
 */
watch(connection.state, (state) => {
    if (state === "open" && authStatus.value === "authenticated") {
        void refreshApprovals();
    }
});

connection.on((message) => {
    if (message.channel !== "agent") {
        return;
    }
    if (message.type === "approvalRequested") {
        // Appended rather than replacing: a turn can stop twice, and a second window is watching the
        // same queue. Ids are unique, so a duplicate push (a reconnect racing the fetch) is dropped.
        if (!pendingApprovals.value.some((request) => request.id === message.request.id)) {
            pendingApprovals.value = [...pendingApprovals.value, message.request];
        }
        return;
    }
    if (message.type === "approvalAnswered") {
        pendingApprovals.value = pendingApprovals.value.filter((request) => request.id !== message.requestId);
    }
});
