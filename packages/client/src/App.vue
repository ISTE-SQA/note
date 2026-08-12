<script setup lang="ts">
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import ContainerPickerDialog from "@/components/ContainerPickerDialog.vue";
import SearchPalette from "@/components/search/SearchPalette.vue";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useColorMode } from "@vueuse/core";

const mode = useColorMode({ storageKey: "note.theme" });
</script>

<template>
    <TooltipProvider :delay-duration="300">
        <RouterView />
    </TooltipProvider>
    <Toaster :theme="mode === 'auto' ? 'system' : mode" rich-colors />
    <ConfirmDialog />
    <ContainerPickerDialog />
    <!-- Mounted next to the other shell dialogs, and for the same reason: it is opened from a global
         shortcut that no single view owns, and it must survive whichever view is on screen. -->
    <SearchPalette />
</template>
