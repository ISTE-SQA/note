<script setup lang="ts">
import {
    AlertDialog,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { answerConfirmation, pendingConfirmation } from "@/state/confirm";
import { computed } from "vue";

/**
 * The single host for `UiApi.confirm`. Mounted once in `App.vue`, in the *shell's* DOM rather than in
 * a plugin's shadow root — a modal that lived inside the container instance could be clipped by the
 * pane it was rendered in, and would inherit the plugin's CSS instead of the shell's.
 */
const open = computed({
    get: () => pendingConfirmation.value !== undefined,
    // Anything that closes the dialog without answering it — Escape, the backdrop, the Cancel button —
    // is a no. The yes has already been recorded by then; `answerConfirmation` only settles once.
    set: (value: boolean) => {
        if (!value) {
            answerConfirmation(false);
        }
    }
});
</script>

<template>
    <AlertDialog v-model:open="open">
        <AlertDialogContent v-if="pendingConfirmation">
            <AlertDialogHeader>
                <AlertDialogTitle>{{ pendingConfirmation.question }}</AlertDialogTitle>
                <AlertDialogDescription v-if="pendingConfirmation.description">
                    {{ pendingConfirmation.description }}
                </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
                <AlertDialogCancel @click="answerConfirmation(false)">Cancel</AlertDialogCancel>
                <!--
                    An ordinary button, not `AlertDialogAction`, and this is the whole of "Delete did
                    nothing". The primitive closes the dialog from its own click handler, which runs
                    *before* the one written here — so the close answered "no" and the yes arrived at a
                    promise that had already been settled. Every confirmation in the product was
                    refused. Closing this way instead means the answer is recorded first and the dialog
                    goes away because the question is gone.
                -->
                <Button @click="answerConfirmation(true)">
                    {{ pendingConfirmation.confirmLabel ?? "Confirm" }}
                </Button>
            </AlertDialogFooter>
        </AlertDialogContent>
    </AlertDialog>
</template>
