<script setup lang="ts">
import ColorSwatches from "@/components/ColorSwatches.vue";
import IconPickerDialog from "@/components/IconPickerDialog.vue";
import { resolveIcon } from "@/components/sidebar/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { describeType } from "@/state/container-types";
import type { Container, LabelColor } from "@note/protocol";
import { computed, ref, watch } from "vue";

/**
 * Icon and colour for any container, in one dialog.
 *
 * **In the shell, not in a plugin**, and deliberately so. `directory` is a plugin type — the registry's
 * `builtIn` list is a fallback that an installed plugin overrides — but an icon and a colour are
 * *platform* columns on `container`, written through the platform's own `PATCH`. A plugin supplies
 * only the default glyph for its type. Putting this in the directory plugin would mean every plugin
 * shipping its own copy, each reaching for the same endpoint, and a table or a mail account getting
 * none of it. The precedent is `ConfigureContainerDialog`: the shell owns the dialog, the plugin owns
 * the fields.
 */
const props = defineProps<{ open: boolean; container: Container }>();
const emit = defineEmits<{
    "update:open": [value: boolean];
    save: [patch: { icon?: string | null; color?: LabelColor | null }];
}>();

const draftIcon = ref<string | null>(null);
const draftColor = ref<LabelColor | null>(null);
const pickingIcon = ref(false);

watch(
    () => props.open,
    (isOpen) => {
        if (isOpen) {
            draftIcon.value = props.container.icon;
            draftColor.value = props.container.color;
        }
    },
    { immediate: true }
);

/** What the row would show with nothing of its own: the type's glyph. */
const fallbackIconName = computed(() => describeType(props.container.type)?.icon ?? null);
const shownIcon = computed(() => resolveIcon(draftIcon.value ?? fallbackIconName.value));

function save(): void {
    emit("update:open", false);
    emit("save", {
        ...(draftIcon.value !== props.container.icon && { icon: draftIcon.value }),
        ...(draftColor.value !== props.container.color && { color: draftColor.value })
    });
}
</script>

<template>
    <Dialog :open="open" @update:open="emit('update:open', $event)">
        <DialogContent class="sm:max-w-sm" data-testid="appearance-dialog">
            <DialogHeader>
                <DialogTitle>Appearance</DialogTitle>
            </DialogHeader>

            <div class="flex flex-col gap-4">
                <div class="flex flex-col gap-2">
                    <Label>Icon</Label>
                    <div class="flex items-center gap-2">
                        <button
                            type="button"
                            class="flex items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-accent"
                            data-testid="appearance-icon"
                            @click="pickingIcon = true"
                        >
                            <component
                                :is="shownIcon"
                                class="size-4"
                                :style="draftColor ? { color: `var(--note-label-${draftColor})` } : undefined"
                            />
                            <span>{{ draftIcon ? "Change…" : "Choose…" }}</span>
                        </button>
                        <!-- Back to the type's own glyph, which is what `null` means in the column. -->
                        <Button
                            v-if="draftIcon"
                            variant="ghost"
                            size="sm"
                            data-testid="appearance-icon-reset"
                            @click="draftIcon = null"
                        >
                            Reset
                        </Button>
                    </div>
                </div>

                <div class="flex flex-col gap-2">
                    <Label>Colour</Label>
                    <ColorSwatches :color="draftColor" @select="draftColor = $event" />
                </div>
            </div>

            <DialogFooter>
                <Button variant="ghost" @click="emit('update:open', false)">Cancel</Button>
                <Button data-testid="appearance-save" @click="save">Save</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>

    <IconPickerDialog
        v-model:open="pickingIcon"
        :icon="draftIcon"
        :subject="container.title || 'this'"
        @select="draftIcon = $event"
    />
</template>
