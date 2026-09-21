<script setup lang="ts">
import WorkspaceSettingsDialog from "@/components/rail/WorkspaceSettingsDialog.vue";
import { requestConfirmation } from "@/state/confirm";
import { closeViewGroup, deleteViewGroup, isEmptyWorkspace, saveWorkspace, setViewGroupFolder } from "@/state/layout";
import type { ViewGroup } from "@note/protocol";
import { Button } from "@note/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger
} from "@note/ui/dropdown-menu";
import { Bookmark, Ellipsis, FolderMinus, Settings2, Trash2, X } from "@lucide/vue";
import { computed, ref } from "vue";

/**
 * A workspace's menu on the phone: what right-clicking its rail tile offers (`ViewGroupButton`), behind
 * a "…" button, because a phone has no right click and a long press on a tile that also switches on a
 * tap is a gesture nobody finds.
 */
const props = defineProps<{ group: ViewGroup }>();

const displayName = computed(() => props.group.name.trim() || "Untitled");
const empty = computed(() => isEmptyWorkspace(props.group));
const settingsOpen = ref(false);

async function remove(): Promise<void> {
    const confirmed = await requestConfirmation(`Delete “${displayName.value}”?`, {
        description: "The workspace and its layout are removed. The containers in its tabs are untouched.",
        confirmLabel: "Delete"
    });
    if (confirmed) {
        await deleteViewGroup(props.group.id);
    }
}
</script>

<template>
    <DropdownMenu>
        <DropdownMenuTrigger as-child>
            <Button
                variant="ghost"
                size="icon"
                class="size-11 shrink-0 text-muted-foreground"
                :aria-label="`Menu for ${displayName}`"
                data-testid="mobile-workspace-menu"
            >
                <Ellipsis class="size-5" />
            </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" class="w-56">
            <DropdownMenuItem :disabled="empty" @select="saveWorkspace(group.id)">
                <Bookmark class="text-muted-foreground" />
                Save workspace
            </DropdownMenuItem>
            <DropdownMenuItem @select="settingsOpen = true">
                <Settings2 class="text-muted-foreground" />
                Workspace settings…
            </DropdownMenuItem>
            <DropdownMenuItem v-if="group.folder" @select="setViewGroupFolder(group.id, null)">
                <FolderMinus class="text-muted-foreground" />
                Take out of “{{ group.folder }}”
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem v-if="group.pinned" variant="destructive" @select="remove">
                <Trash2 />
                Delete
            </DropdownMenuItem>
            <DropdownMenuItem :disabled="!group.open" @select="closeViewGroup(group.id)">
                <X class="text-muted-foreground" />
                Close
            </DropdownMenuItem>
        </DropdownMenuContent>
    </DropdownMenu>

    <WorkspaceSettingsDialog v-model:open="settingsOpen" :group="group" />
</template>
