<script setup lang="ts">
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import ConfigureContainerDialog from "@/components/ConfigureContainerDialog.vue";
import ContainerPickerDialog from "@/components/ContainerPickerDialog.vue";
import NotificationCentre from "@/components/notifications/NotificationCentre.vue";
import PluginTooltip from "@/components/PluginTooltip.vue";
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
    <!--
        Everything is inside the provider, not just the router view. The dialogs below hold rows that
        use `components/ui/tooltip` too — a search hit's timestamp, a notification's — and reka's
        trigger injects this context rather than defaulting: outside it, the component throws while
        rendering and takes the whole list down with it.
    -->
    <TooltipProvider :delay-duration="300">
        <RouterView />
        <Toaster :theme="mode === 'auto' ? 'system' : mode" rich-colors />
        <ConfirmDialog />
        <ContainerPickerDialog />
        <ConfigureContainerDialog />
        <!-- The tooltip a plugin asks for. It is not reka's, because what it labels is inside a shadow
             root: there is no trigger element out here to wrap. -->
        <PluginTooltip />
        <!-- Mounted next to the other shell dialogs, and for the same reason: they are opened from a
             global shortcut that no single view owns, and must survive whichever view is on screen. -->
        <SearchPalette />
        <NotificationCentre />
    </TooltipProvider>
</template>
