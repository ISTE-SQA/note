<script setup lang="ts">
import ColorSwatches from "@/components/ColorSwatches.vue";
import IconPickerDialog from "@/components/IconPickerDialog.vue";
import { resolveIcon } from "@/components/sidebar/icons";
import { updateViewGroupAppearance } from "@/state/layout";
import type { LabelColor, ViewGroup } from "@note/protocol";
import { Button } from "@note/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { computed, ref, watch } from "vue";

/**
 * Name, icon and colour, in one dialog — opened from a workspace tile's menu on the rail and from a
 * row's menu in the phone's workspace list.
 *
 * A dialog rather than the rail's own surface for the reason the rename always needed one: the rail
 * is one icon wide, and an `Input` in it would be about four characters of visible text, which is
 * not a rename, it is a guess. They are together because they are one question — what is this
 * workspace called and what does it look like — and were three menu entries and two dialogs.
 *
 * The icon grid stays a dialog of its own behind a button. Seventeen hundred icons is not a field.
 */
const props = defineProps<{ group: ViewGroup }>();
const open = defineModel<boolean>("open", { required: true });

const displayName = computed(() => props.group.name.trim() || "Untitled");

const draft = ref("");
const draftIcon = ref<string | null>(null);
const draftColor = ref<LabelColor | null>(null);
const pickingIcon = ref(false);

/** Filled from the group every time it opens, so a cancelled edit is not there the next time. */
watch(
    open,
    (value) => {
        if (value) {
            draft.value = props.group.name;
            draftIcon.value = props.group.icon;
            draftColor.value = props.group.color;
        }
    },
    { immediate: true }
);

function commit(): void {
    const name = draft.value.trim();
    open.value = false;
    void updateViewGroupAppearance(props.group.id, {
        ...(name.length > 0 && name !== props.group.name && { name }),
        ...(draftIcon.value !== props.group.icon && { icon: draftIcon.value }),
        ...(draftColor.value !== props.group.color && { color: draftColor.value })
    });
}
</script>

<template>
    <Dialog v-model:open="open">
        <DialogContent class="sm:max-w-sm" data-testid="rail-settings-dialog">
            <DialogHeader>
                <DialogTitle>Workspace settings</DialogTitle>
            </DialogHeader>

            <div class="flex flex-col gap-4">
                <div class="flex flex-col gap-2">
                    <Label for="workspace-name">Name</Label>
                    <Input
                        id="workspace-name"
                        v-model="draft"
                        autofocus
                        data-testid="rail-rename-input"
                        @keydown.enter.prevent="commit"
                    />
                </div>

                <div class="flex flex-col gap-2">
                    <Label>Icon</Label>
                    <button
                        type="button"
                        class="flex w-fit items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-accent"
                        data-testid="rail-settings-icon"
                        @click="pickingIcon = true"
                    >
                        <component
                            :is="resolveIcon(draftIcon)"
                            v-if="draftIcon"
                            class="size-4"
                            :style="draftColor ? { color: `var(--note-label-${draftColor})` } : undefined"
                        />
                        <span v-else class="text-muted-foreground">No icon</span>
                        <span v-if="draftIcon" class="text-muted-foreground">Change…</span>
                    </button>
                </div>

                <div class="flex flex-col gap-2">
                    <Label>Colour</Label>
                    <ColorSwatches :color="draftColor" @select="draftColor = $event" />
                </div>
            </div>

            <DialogFooter>
                <Button variant="ghost" @click="open = false">Cancel</Button>
                <Button data-testid="rail-rename-save" @click="commit">Save</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>

    <IconPickerDialog
        v-model:open="pickingIcon"
        :icon="group.icon"
        :subject="displayName"
        @select="(name: string | null) => (draftIcon = name)"
    />
</template>
