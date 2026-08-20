<script setup lang="ts">
import {
    AlertDialog,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle
} from "@note/ui/alert-dialog";
import { Button } from "@note/ui/button";
import { answerApproval, currentApproval, pendingApprovals } from "@/state/approvals";
import { ShieldAlert } from "@lucide/vue";
import { computed } from "vue";

/**
 * "The assistant would like to…" (ADR 0035).
 *
 * Mounted once in the shell, not inside the chat panel, and that is the point rather than a detail:
 * an approval is addressed to a **person**, not to a conversation. The turn behind it is blocked; if
 * the question only appeared where the turn started, then closing that tab — or a workflow with no
 * tab at all (ADR 0037) — would leave something waiting where nobody can see it.
 *
 * One at a time. Approvals queue behind each other because two of these on screen together is two
 * questions nobody reads carefully, and the whole value of the dialog is that it is read.
 */
const open = computed({
    get: () => currentApproval.value !== undefined,
    /**
     * Escape and the backdrop are a **no**, as everywhere else in the product. That is the safe
     * reading and it is also the honest one: dismissing a question is not answering it, and the only
     * outcome that cannot surprise somebody is the one where nothing happened.
     */
    set: (value: boolean) => {
        const request = currentApproval.value;
        if (!value && request) {
            answerApproval(request.id, "reject");
        }
    }
});

/** What the class means, in the sentence the person is reading rather than in the vocabulary. */
const note = computed(() => {
    if (!currentApproval.value) {
        return "";
    }
    return currentApproval.value.risk === "confirm"
        ? "This one always asks, whichever mode the conversation is in."
        : "This conversation is in ask mode, so changes are offered rather than made.";
});

const queued = computed(() => Math.max(0, pendingApprovals.value.length - 1));
</script>

<template>
    <AlertDialog v-model:open="open">
        <AlertDialogContent v-if="currentApproval" data-testid="agent-approval">
            <AlertDialogHeader>
                <AlertDialogTitle class="flex items-start gap-2">
                    <ShieldAlert class="mt-0.5 size-5 shrink-0 text-amber-600 dark:text-amber-500" />
                    <span>{{ currentApproval.question }}</span>
                </AlertDialogTitle>
                <AlertDialogDescription>
                    {{ note }}
                    <span v-if="queued > 0" class="block pt-1 opacity-80">
                        {{ queued }} more waiting after this one.
                    </span>
                </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter class="sm:flex-col sm:items-stretch sm:gap-2">
                <div class="flex justify-end gap-2">
                    <!--
                        Ordinary buttons rather than `AlertDialogAction`: the primitive closes the
                        dialog from its own click handler, which runs *before* the one written here,
                        so the close would answer "no" and the real answer would arrive at a question
                        that had already been settled. See `ConfirmDialog.vue`, where this cost a day.
                    -->
                    <Button
                        variant="ghost"
                        data-testid="agent-approval-reject"
                        @click="answerApproval(currentApproval.id, 'reject')"
                    >
                        No
                    </Button>
                    <Button data-testid="agent-approval-approve" @click="answerApproval(currentApproval.id, 'approve')">
                        Yes, do it
                    </Button>
                </div>
                <!--
                    Offered for `write` and never for `confirm`. That is the entire difference between
                    the two classes, so a button that appeared on both would erase one of them.
                -->
                <Button
                    v-if="currentApproval.stickable"
                    variant="outline"
                    size="sm"
                    class="w-full"
                    data-testid="agent-approval-always"
                    @click="answerApproval(currentApproval.id, 'approveAlways')"
                >
                    Yes, and stop asking about this in this conversation
                </Button>
            </AlertDialogFooter>
        </AlertDialogContent>
    </AlertDialog>
</template>
