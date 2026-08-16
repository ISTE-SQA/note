<script setup lang="ts">
import ContainerPicker from "@/components/ContainerPicker.vue";
import { Button } from "@note/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { answerPick, pendingPick } from "@/state/picker";
import { computed, nextTick, useTemplateRef, watch } from "vue";

/**
 * The single host for `UiApi.pickContainer`, mounted once in `App.vue` — in the shell's DOM, not in a
 * plugin's shadow root, for the same reasons as `ConfirmDialog`.
 *
 * All it does now is put {@link ContainerPicker} in a dialog and answer the promise. The browsing
 * lives in the component rather than here so that the search filter's *Inside* pill can host exactly
 * the same thing in a popover; two pickers that disagree about what a container is would be one too
 * many.
 *
 * The dialog no longer resizes as you look around, which is the whole reason the picker walks one
 * level at a time: its list is a fixed height, so this box is the same box from the moment it opens.
 */
const open = computed({
    get: () => pendingPick.value !== undefined,
    set: (value: boolean) => {
        if (!value) {
            answerPick(null);
        }
    }
});

const picker = useTemplateRef<InstanceType<typeof ContainerPicker>>("picker");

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

            <ContainerPicker ref="picker" fill :types="pendingPick?.types" @pick="answerPick">
                <template #actions>
                    <Button variant="ghost" size="sm" @click="answerPick(null)">Cancel</Button>
                </template>
            </ContainerPicker>
        </DialogContent>
    </Dialog>
</template>
