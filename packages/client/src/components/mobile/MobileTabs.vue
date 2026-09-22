<script setup lang="ts">
import MobileScreen from "@/components/mobile/MobileScreen.vue";
import MobileTabList from "@/components/mobile/MobileTabList.vue";
import { activeGroup, closeEveryTab } from "@/state/layout";
import { flatTabs, showScreen } from "@/state/mobile";
import { Button } from "@note/ui/button";

/** Behind the tab count: this workspace's tabs, and nothing else. */

/** Every tab, and back to the page: there is no list left to look at. */
function closeAll(): void {
    closeEveryTab();
    showScreen("page");
}
</script>

<template>
    <MobileScreen title="Tabs" tabs testid="mobile-tabs-screen">
        <div class="flex items-center gap-2 pr-2 pl-4">
            <p
                class="min-w-0 flex-1 truncate text-xs font-medium tracking-wide text-muted-foreground uppercase select-none"
            >
                Open in {{ activeGroup?.name.trim() || "this workspace" }}
            </p>
            <Button
                v-if="flatTabs.length > 0"
                variant="ghost"
                size="sm"
                class="text-muted-foreground"
                data-testid="mobile-close-all-tabs"
                @click="closeAll"
            >
                Close all
            </Button>
        </div>
        <MobileTabList />
    </MobileScreen>
</template>
