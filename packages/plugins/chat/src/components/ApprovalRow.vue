<script setup lang="ts">
import StepRow from "./StepRow.vue";
import { Button } from "@note/ui/button";
import { answerApproval } from "../lib/approvals.js";
import type { ApprovalRequest } from "@note/protocol";
import { ShieldAlert } from "@lucide/vue";
import { computed } from "vue";

/**
 * "The assistant would like to…", **in the conversation** (ADR 0091).
 *
 * It was a modal over the whole application (ADR 0035, `client/src/components/ApprovalDialog.vue`,
 * which still draws the ones with no chat behind them). Two things were wrong with that once the
 * workflow runner stopped asking:
 *
 *  - **It covered the answer to its own question.** "Delete “Q3 notes”?" is answerable from what the
 *    agent said it was doing two paragraphs above, and the dialog was on top of exactly that. People
 *    dismissed it to read the transcript, which the dialog reads as a no.
 *  - **It was the wrong size.** A question about one tool call in one turn arrived with the weight of
 *    an application-modal alert — the backdrop, the centred card, the trapped focus — for something
 *    that is a step in a list of steps.
 *
 * So it is a row on the rail, in the place the call itself would have been, and it is where the eye
 * already is. The turn is parked either way; nothing about the wait changes, only where it is said.
 *
 * The buttons are the same three answers and mean the same things — Escape does **not** answer here,
 * because there is nothing to dismiss and a row that vanished on a keystroke would be worse than the
 * dialog ever was.
 */
const props = defineProps<{ request: ApprovalRequest }>();

/** What the class means, in the sentence the person is reading rather than in the vocabulary. */
const note = computed(() =>
    props.request.risk === "confirm"
        ? "This one always asks, whichever mode the conversation is in."
        : "This conversation is in ask mode, so changes are offered rather than made."
);

/**
 * How far this yes reaches (ADR 0094).
 *
 * Said out loud because it is the one answer here that covers more than the call it is about: the
 * assistant will go on to put things in what it just made, and being asked about each of those
 * separately is the same question in smaller pieces. A consent that widens is fine. A consent that
 * widens without saying so is not, and this row is the only place the sentence can be written.
 */
const reach = computed(() =>
    props.request.grantsContents ? "Yes also covers what the assistant puts inside it, in this conversation." : ""
);
</script>

<template>
    <StepRow :first="false" :last="true" :expanded="true">
        <template #icon>
            <ShieldAlert class="text-amber-600 dark:text-amber-500" />
        </template>

        <div
            class="border-border bg-card mb-1 flex flex-col gap-2 rounded-md border p-2.5"
            data-testid="agent-approval"
        >
            <div class="flex flex-col gap-0.5">
                <p class="text-sm font-medium">{{ request.question }}</p>
                <p class="text-muted-foreground text-xs">{{ note }}</p>
                <p v-if="reach" class="text-muted-foreground text-xs" data-testid="agent-approval-reach">
                    {{ reach }}
                </p>
            </div>

            <div class="flex flex-wrap items-center gap-1.5">
                <Button size="sm" data-testid="agent-approval-approve" @click="answerApproval(request.id, 'approve')">
                    Yes, do it
                </Button>
                <Button
                    size="sm"
                    variant="ghost"
                    data-testid="agent-approval-reject"
                    @click="answerApproval(request.id, 'reject')"
                >
                    No
                </Button>
                <!--
                    Offered for `write` and never for `confirm`. That is the entire difference between
                    the two classes, so a button that appeared on both would erase one of them.
                -->
                <Button
                    v-if="request.stickable"
                    size="sm"
                    variant="outline"
                    data-testid="agent-approval-always"
                    @click="answerApproval(request.id, 'approveAlways')"
                >
                    Yes, and stop asking here
                </Button>
            </div>
        </div>
    </StepRow>
</template>
