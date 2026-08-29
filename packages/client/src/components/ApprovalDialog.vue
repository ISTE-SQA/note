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
 * A question with **no conversation to ask it in** (ADR 0035, narrowed by ADR 0091).
 *
 * This used to draw every approval, over everything, and the argument was that one is addressed to a
 * person rather than to a chat. What has changed is not that argument but the population: a graph's
 * operate steps no longer ask (ADR 0091), and a tool call in a chat is now drawn on that turn's own
 * rail, over the transcript that explains why it is being made. What is left here is the `ask` node —
 * somebody drew "put this to me" into a workflow that runs on a schedule — and for that there is
 * genuinely nowhere else: no tab, no transcript, nothing on screen the question belongs beside.
 *
 * Which is also why it stays a modal rather than becoming a toast. It is the one case where the thing
 * being interrupted is the person's whole session, because nothing they can see is what it is about.
 *
 * One at a time. They queue behind each other because two of these on screen together is two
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

/**
 * Where it came from, since nothing on screen says so.
 *
 * The chat's own rows can lean on the transcript above them; this one cannot lean on anything, so it
 * has to name the thing that asked.
 */
const note = computed(() =>
    currentApproval.value ? "A workflow stopped here to ask you, and it is waiting for the answer." : ""
);

/** The rest of *this* queue — the chat's questions are drawn in the chat and are not counted here. */
const queued = computed(() => Math.max(0, pendingApprovals.value.filter((request) => !request.chatId).length - 1));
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
