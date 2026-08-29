<script setup lang="ts">
import IconPickerDialog from "@/components/IconPickerDialog.vue";
import { answerIconPick, pendingIconPick } from "@/state/icon-picker";
import { computed } from "vue";

/**
 * The single host for `UiApi.pickIcon`, mounted once in `App.vue` beside the container picker's.
 *
 * A host and not the dialog itself, because {@link IconPickerDialog} is also used *directly* — the
 * workspace button and the container appearance dialog each own an instance, with the icon they are
 * editing bound to it. This is the other way in: the promise-shaped one, for a caller that has no
 * template in the shell to put a dialog in. A plugin is exactly that caller.
 *
 * Closing without choosing resolves `undefined` rather than `null`: see `state/icon-picker.ts`.
 * `null` is a real answer here — it is the grid's "no icon" tile — and a caller that could not tell
 * the two apart would clear an icon every time somebody pressed Escape.
 */
const open = computed({
    get: () => pendingIconPick.value !== undefined,
    set: (value: boolean) => {
        if (!value) {
            answerIconPick(undefined);
        }
    }
});
</script>

<template>
    <IconPickerDialog
        v-model:open="open"
        :icon="pendingIconPick?.icon ?? null"
        :subject="pendingIconPick?.subject"
        @select="answerIconPick"
    />
</template>
