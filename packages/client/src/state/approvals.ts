import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
import { api, authStatus } from "@/state/auth";
import type { ApprovalAnswer, ApprovalRequest } from "@note/protocol";
import { computed, ref, watch, type ComputedRef, type Ref } from "vue";

/**
 * What is waiting for a person to say yes (ADR 0035, ADR 0037).
 *
 * **The one part of the agent that is not the chat plugin's** (ADR 0052), and deliberately: an
 * approval is addressed to the *person*, and the job behind it is blocked wherever they happen to be
 * looking. It is asked by the platform's operation registry, it is answered from a dialog the shell
 * mounts over everything, and a **workflow** raises one with no conversation anywhere near it. The
 * chat is where most of them start; it is not what they are about.
 *
 * Held here rather than in a conversation, so a request that arrives while the panel is closed is not
 * lost — the turn behind it is blocked either way, and a question nobody can see is how a blocked
 * turn becomes "the agent stopped". The dialog shows the oldest and the rest queue behind it, because
 * two questions on screen at once is two questions nobody reads.
 */
export const pendingApprovals: Ref<ApprovalRequest[]> = ref([]);

/** The one being asked. The rest wait; a queue of dialogs is a queue nobody answers carefully. */
export const currentApproval: ComputedRef<ApprovalRequest | undefined> = computed(() => pendingApprovals.value[0]);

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
export async function refreshApprovals(): Promise<void> {
    try {
        pendingApprovals.value = await api.pendingApprovals();
    } catch (error) {
        logger.debug("could not load pending approvals", error);
    }
}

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
