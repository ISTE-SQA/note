<script setup lang="ts">
import MobileScreen from "@/components/mobile/MobileScreen.vue";
import StartPage from "@/components/start/StartPage.vue";
import { searchAgain, showScreen } from "@/state/mobile";
import { SEARCH_SCREEN } from "@/state/start";
import { useTemplateRef, watch } from "vue";

/**
 * The bar's Search as a screen of its own: the start page's box and results, over no tab.
 *
 * It used to open a start tab — the desktop's new-tab page — and on the phone that is a whole page in
 * the tab list for a search that may come to nothing. Here nothing is opened until a result is: that
 * opens as a tab, like a row in Browse, and the page comes forward. The term is kept for the next
 * time the screen comes up (`SEARCH_SCREEN`), as a search box in an app is.
 *
 * Coming forward is said by the page itself (`opened`) rather than left to the tab in front changing
 * (`MobileShell`): a result that is the tab already in front changes nothing there.
 */
const start = useTemplateRef<InstanceType<typeof StartPage>>("start");
watch(searchAgain, () => start.value?.focusBox());
</script>

<template>
    <MobileScreen title="Search" :scroll="false" testid="mobile-search-screen">
        <StartPage ref="start" :screen="SEARCH_SCREEN" autofocus class="min-h-0 flex-1" @opened="showScreen('page')" />
    </MobileScreen>
</template>
