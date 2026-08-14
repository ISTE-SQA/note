<script setup lang="ts">
import ContainerTreePicker from "@/components/ContainerTreePicker.vue";
import { Button } from "@/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle
} from "@/components/ui/dialog";
import { answerPick, pendingPick } from "@/state/picker";
import { computed, nextTick, useTemplateRef, watch } from "vue";

/**
 * The single host for `UiApi.pickContainer`, mounted once in `App.vue` — in the shell's DOM, not in a
 * plugin's shadow root, for the same reasons as `ConfirmDialog`.
 *
 * All it does now is put {@link ContainerTreePicker} in a dialog and answer the promise. It used to be
 * the picker as well, and the picker was a search box over a flat list — which is a fine way to find
 * something you can name and a bad way to answer "which of these is the right folder". The tree is in
 * the component so that the search filter's *Inside* pill can host exactly the same thing in a
 * popover; two pickers that disagree about what a container is would be one too many.
 */
const open = computed({
    get: () => pendingPick.value !== undefined,
    set: (value: boolean) => {
        if (!value) {
            answerPick(null);
        }
    }
});

const picker = useTemplateRef<InstanceType<typeof ContainerTreePicker>>("picker");

watch(pendingPick, (request) => {
    if (request) {
        void nextTick(() => picker.value?.focus());
    }
});
</script>

<template>
    <Dialog v-model:open="open">
        <DialogContent class="z-[60] flex max-h-[70vh] flex-col gap-4 sm:max-w-lg" data-slot="container-picker">
            <DialogHeader>
                <DialogTitle>{{ pendingPick?.title ?? "Choose a container" }}</DialogTitle>
                <DialogDescription>Browse your containers, or search every one you can read.</DialogDescription>
            </DialogHeader>

            <ContainerTreePicker ref="picker" fill :types="pendingPick?.types" @pick="answerPick" />

            <DialogFooter>
                <Button variant="ghost" @click="answerPick(null)">Cancel</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
</template>
