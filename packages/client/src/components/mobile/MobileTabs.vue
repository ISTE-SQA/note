<script setup lang="ts">
import MobileScreen from "@/components/mobile/MobileScreen.vue";
import MobileTabList from "@/components/mobile/MobileTabList.vue";
import { activeGroup } from "@/state/layout";

/** Behind the tab count: this workspace's tabs, and nothing else. */
</script>

<template>
    <MobileScreen title="Tabs" tabs testid="mobile-tabs-screen">
        <p class="px-4 pb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase select-none">
            Open in {{ activeGroup?.name.trim() || "this workspace" }}
        </p>
        <MobileTabList />
    </MobileScreen>
</template>
