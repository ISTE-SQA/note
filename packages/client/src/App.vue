<script setup lang="ts">
import ApprovalDialog from "@/components/ApprovalDialog.vue";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import ConfigureContainerDialog from "@/components/ConfigureContainerDialog.vue";
import ContainerPickerDialog from "@/components/ContainerPickerDialog.vue";
import IconPickerHost from "@/components/IconPickerHost.vue";
import ImagePreview from "@/components/ImagePreview.vue";
import NamePromptDialog from "@/components/NamePromptDialog.vue";
import PluginTooltip from "@/components/PluginTooltip.vue";
import SearchPalette from "@/components/search/SearchPalette.vue";
import { Toaster } from "@note/ui/sonner";
import { TooltipProvider } from "@note/ui/tooltip";
import { installShellBindings } from "@/lib/shell-bindings";
import { installTips } from "@/state/tooltip";
import { watchForImagePreviews } from "@/state/lightbox";
import { installLinkHandling } from "@/state/links";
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
let disposeLinks: (() => void) | undefined;
onMounted(() => {
    disposeBindings = installShellBindings();
    disposeTips = installTips();
    // The other half of the same idea: an `<img>` in rendered markdown or in the editor asks for the
    // viewer by dispatching a composed event, and this is what hears it — through shadow roots, for
    // every plugin at once. See `state/lightbox.ts`.
    watchForImagePreviews();
    // And links: a wiki's address or a `mailto:` opens inside Note, from wherever it was drawn.
    disposeLinks = installLinkHandling();
});
onBeforeUnmount(() => {
    disposeBindings?.();
    disposeTips?.();
    disposeLinks?.();
});
</script>

<template>
    <!--
        Everything is inside the provider, not just the router view. The dialogs below hold rows that
        use `components/ui/tooltip` too — a search hit's timestamp — and reka's
        trigger injects this context rather than defaulting: outside it, the component throws while
        rendering and takes the whole list down with it.
    -->
    <TooltipProvider :delay-duration="300">
        <RouterView />
        <Toaster :theme="theme" rich-colors />
        <ConfirmDialog />
        <!-- The phone's rename and create: a row too narrow for a box asks here (`state/name-prompt.ts`). -->
        <NamePromptDialog />
        <!-- In the shell, not in the chat panel: an approval is addressed to the person, and the turn
             behind it is blocked wherever they happen to be looking (ADR 0035, ADR 0037). -->
        <ApprovalDialog />
        <ContainerPickerDialog />
        <!-- The grid behind `ui.pickIcon`. Out here for the same reason the container picker is: it is
             a dialog, and a dialog opened from inside a plugin's shadow root belongs to the shell. -->
        <IconPickerHost />
        <ConfigureContainerDialog />
        <!-- The tooltip a plugin asks for. It is not reka's, because what it labels is inside a shadow
             root: there is no trigger element out here to wrap. -->
        <PluginTooltip />
        <!-- A picture at the size of the window, from anywhere in the product. Here rather than in a
             pane because a pane is exactly what it has to cover. -->
        <ImagePreview />
        <!-- Mounted next to the other shell dialogs, and for the same reason: it is opened from a
             global shortcut that no single view owns, and must survive whichever view is on screen.
             The notification centre used to sit here too and no longer does — it is a popover now,
             and a popover belongs to its trigger, which is the rail's bell. -->
        <SearchPalette />
    </TooltipProvider>
</template>
