<script setup lang="ts">
import { answerName, pendingName } from "@/state/name-prompt";
import { Button } from "@note/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { Input } from "@note/ui/input";
import { computed, nextTick, ref, watch, type ComponentPublicInstance } from "vue";

/**
 * The single host for `requestName` — see `state/name-prompt.ts`. Mounted once in `App.vue`, beside
 * `ConfirmDialog`, for the same reasons.
 */
const draft = ref("");
const inputRef = ref<ComponentPublicInstance | null>(null);

const open = computed({
    get: () => pendingName.value !== undefined,
    // Escape, the backdrop and Cancel are all a no; the yes has settled before the dialog goes away.
    set: (value: boolean) => {
        if (!value) {
            answerName(undefined);
        }
    }
});

/**
 * Filled and selected every time it opens, so typing replaces the placeholder name — which is the
 * whole point of asking. After a tick, because the input is inside the dialog's content and does not
 * exist until the dialog has rendered it.
 */
watch(pendingName, async (request) => {
    if (!request) {
        return;
    }
    draft.value = request.initial;
    await nextTick();
    const element = inputRef.value?.$el as HTMLInputElement | undefined;
    element?.focus();
    element?.select();
});

function commit(): void {
    if (draft.value.trim().length > 0) {
        answerName(draft.value);
    }
}
</script>

<template>
    <Dialog v-model:open="open">
        <DialogContent v-if="pendingName" class="sm:max-w-sm" data-testid="name-prompt">
            <DialogHeader>
                <DialogTitle>{{ pendingName.title }}</DialogTitle>
            </DialogHeader>
            <Input
                ref="inputRef"
                v-model="draft"
                aria-label="Name"
                autocomplete="off"
                enterkeyhint="done"
                data-testid="name-prompt-input"
                @keydown.enter.prevent="commit"
            />
            <DialogFooter>
                <Button variant="ghost" @click="answerName(undefined)">Cancel</Button>
                <Button :disabled="draft.trim().length === 0" data-testid="name-prompt-save" @click="commit">
                    {{ pendingName.confirmLabel ?? "Save" }}
                </Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
</template>
