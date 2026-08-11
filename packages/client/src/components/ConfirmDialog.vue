<script setup lang="ts">
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle
} from "@/components/ui/alert-dialog";
import { answerConfirmation, pendingConfirmation } from "@/state/confirm";
import { computed } from "vue";

/**
 * The single host for `UiApi.confirm`. Mounted once in `App.vue`, in the *shell's* DOM rather than in
 * a plugin's shadow root — a modal that lived inside the container instance could be clipped by the
 * pane it was rendered in, and would inherit the plugin's CSS instead of the shell's.
 */
const open = computed({
    get: () => pendingConfirmation.value !== undefined,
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
                <AlertDialogAction @click="answerConfirmation(true)">
                    {{ pendingConfirmation.confirmLabel ?? "Confirm" }}
                </AlertDialogAction>
            </AlertDialogFooter>
        </AlertDialogContent>
    </AlertDialog>
</template>
