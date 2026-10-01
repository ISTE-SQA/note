<script setup lang="ts">
import MobileScreen from "@/components/mobile/MobileScreen.vue";
import PluginViewHost from "@/components/plugin/PluginViewHost.vue";
import { pluginViewLabel, screenTabId } from "@/state/plugin-views";
import { screenView } from "@/state/mobile";
import { computed } from "vue";

/**
 * A plugin's container-less view as a screen — the agent's draft, before its first message.
 *
 * On the desktop that is a tab (ADR 0052); on the phone a tab is a page in the tab list, and a
 * question not yet asked was one more of them every time the agent was pressed. So it is drawn here,
 * over no tab, and the plugin is not told: `state/plugin-views.ts` answers its `tab()` with this
 * screen, and the container its first message makes opens as a tab and brings the page forward.
 *
 * The view's state is kept under the screen rather than a tab, so a half-written question is still
 * there after a look at something else.
 */
const kind = computed(() => screenView.value);
const title = computed(() => (kind.value ? (pluginViewLabel(kind.value)?.title ?? "") : ""));
</script>

<template>
    <MobileScreen :title="title" :scroll="false" testid="mobile-view-screen">
        <PluginViewHost
            v-if="kind"
            :key="kind"
            :kind="kind"
            :tab-id="screenTabId(kind)"
            :scope="screenTabId(kind)"
            active
            class="min-h-0 flex-1"
        />
    </MobileScreen>
</template>
