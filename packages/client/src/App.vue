<script setup lang="ts">
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import ContainerPickerDialog from "@/components/ContainerPickerDialog.vue";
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
</template>
