<script setup lang="ts">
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
</template>
