<script setup lang="ts">
import ContainerQuickPick from "@/components/ContainerQuickPick.vue";
import { answerPick, pendingPick } from "@/state/picker";
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from "reka-ui";
import { computed, nextTick, useTemplateRef, watch } from "vue";

/**
 * The single host for `UiApi.pickContainer`, mounted once in `App.vue` — in the shell's DOM, not in a
 * plugin's shadow root, for the same reasons as `ConfirmDialog`.
 *
 * **It is deliberately not a dialog to look at.** The primitives are the dialog's, because what they
 * buy is real — a focus trap, Escape, a click outside that answers `null`, and the `role="dialog"`
 * that tells a screen reader the rest of the page is inert. What is dropped is everything that made it
 * *read* as a form: the centred box, the heavy scrim, the title and description saying in two lines
 * what the field says in one, and the footer of buttons. What is left is a quick-open box — near the
 * top of the window, where the eye already is, over a scrim light enough to keep the tab you are
 * choosing *for* visible behind it.
 *
 * The caller's `title` becomes the field's placeholder rather than a heading. "Choose a folder for
 * chats" is a prompt, and a prompt belongs where the typing happens.
 */
const open = computed({
    get: () => pendingPick.value !== undefined,
    set: (value: boolean) => {
        if (!value) {
            answerPick(null);
        }
    }
});

const picker = useTemplateRef<InstanceType<typeof ContainerQuickPick>>("picker");

watch(pendingPick, (request) => {
    if (request) {
        void nextTick(() => picker.value?.focus());
    }
});
</script>

<template>
    <DialogRoot v-model:open="open">
        <DialogPortal>
            <DialogOverlay
                class="fixed inset-0 z-[60] bg-black/25 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
            />
            <DialogContent
                data-slot="container-picker"
                class="fixed top-[12vh] left-1/2 z-[60] flex max-h-[70vh] w-[min(38rem,calc(100vw-2rem))] -translate-x-1/2 flex-col overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-2xl duration-150 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=open]:slide-in-from-top-2"
            >
                <!-- Required by the pattern, said once, and not drawn: the placeholder is the prompt. -->
                <DialogTitle class="sr-only">{{ pendingPick?.title ?? "Choose a container" }}</DialogTitle>
                <DialogDescription class="sr-only">
                    Search every container you can read, or type a path to walk into a folder.
                </DialogDescription>

                <ContainerQuickPick
                    ref="picker"
                    :types="pendingPick?.types"
                    :placeholder="pendingPick?.title ?? 'Search containers, or type a path'"
                    @pick="answerPick"
                    @close="answerPick(null)"
                />
            </DialogContent>
        </DialogPortal>
    </DialogRoot>
</template>
