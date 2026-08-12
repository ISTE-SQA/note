<script setup lang="ts">
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import ContainerPickerDialog from "@/components/ContainerPickerDialog.vue";
import NotificationCentre from "@/components/notifications/NotificationCentre.vue";
import SearchPalette from "@/components/search/SearchPalette.vue";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { installShellBindings } from "@/lib/shell-bindings";
import { useColorMode } from "@vueuse/core";
import { onBeforeUnmount, onMounted } from "vue";

const mode = useColorMode({ storageKey: "note.theme" });

/**
 * The global keybinding layer is installed here rather than in the shell view, because the shortcuts
 * it carries are not the shell's alone: Ctrl-K and the settings shortcut have to work over the search
 * view too, and every binding already guards itself on there being a session (§2.4.4).
 */
let disposeBindings: (() => void) | undefined;
onMounted(() => {
    disposeBindings = installShellBindings();
});
onBeforeUnmount(() => {
    disposeBindings?.();
});
</script>

<template>
    <TooltipProvider :delay-duration="300">
        <RouterView />
    </TooltipProvider>
    <Toaster :theme="mode === 'auto' ? 'system' : mode" rich-colors />
    <ConfirmDialog />
    <ContainerPickerDialog />
    <!-- Mounted next to the other shell dialogs, and for the same reason: they are opened from a
         global shortcut that no single view owns, and must survive whichever view is on screen. -->
    <SearchPalette />
    <NotificationCentre />
</template>
