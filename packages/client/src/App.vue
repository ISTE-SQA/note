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
import { installTips } from "@/state/tooltip";
import { theme } from "@/lib/theme";
import { onBeforeUnmount, onMounted } from "vue";

/**
 * The global keybinding layer is installed here rather than in the shell view, because the shortcuts
 * it carries are not the shell's alone: Ctrl-K and the settings shortcut have to work over the search
 * view too, and every binding already guards itself on there being a session (§2.4.4).
 */
let disposeBindings: (() => void) | undefined;
/**
 * `data-tip` anywhere in the product, including inside a plugin's shadow root, drawn by the same label
 * as everything else (ADR 0018). One listener, here, for the same reason the keybindings are here:
 * nothing on screen owns it, and it has to outlive whichever view is.
 */
let disposeTips: (() => void) | undefined;
onMounted(() => {
    disposeBindings = installShellBindings();
    disposeTips = installTips();
});
onBeforeUnmount(() => {
    disposeBindings?.();
    disposeTips?.();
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
        <Toaster :theme="theme" rich-colors />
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
