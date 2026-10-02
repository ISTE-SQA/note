<script setup lang="ts">
import MobileActivity from "@/components/mobile/MobileActivity.vue";
import MobileBar from "@/components/mobile/MobileBar.vue";
import MobileBrowse from "@/components/mobile/MobileBrowse.vue";
import MobileHeader from "@/components/mobile/MobileHeader.vue";
import MobilePage from "@/components/mobile/MobilePage.vue";
import MobileSearch from "@/components/mobile/MobileSearch.vue";
import MobileSearchDialog from "@/components/mobile/MobileSearchDialog.vue";
import MobileTabs from "@/components/mobile/MobileTabs.vue";
import MobileView from "@/components/mobile/MobileView.vue";
import MobileWorkspace from "@/components/mobile/MobileWorkspace.vue";
import MobileWorkspaces from "@/components/mobile/MobileWorkspaces.vue";
import MobileKeyboardBar from "@/components/mobile/MobileKeyboardBar.vue";
import {
    closePanel,
    keyboardBarShown,
    keyboardPanel,
    panelHeight,
    panelPull,
    typing,
    watchKeyboard
} from "@/state/keyboard";
import { ensureViewGroupsLoaded, promoteTab } from "@/state/layout";
import { awayScreens, barsHidden, frontTab, mobileScreen, showScreen } from "@/state/mobile";
import { centreOpen } from "@/state/notifications";
import { computed, onMounted, onBeforeUnmount, ref, watch } from "vue";

/**
 * The shell on a phone (`compact` in `state/mobile.ts`): one page, a header over it, a bar under it, and
 * full screens that come up over it from the bar.
 *
 * The page stays mounted underneath every other screen, hidden the way a background tab is, so the
 * views in it are not torn down and rebuilt every time somebody looks at their tabs. The other screens
 * are mounted only while they are in front: they are lists, and cheap.
 *
 * Nothing here owns the layout. It is the desktop's, read as a flat list and never divided or
 * rearranged, so a workspace arranged on a desktop comes back to the desktop exactly as it was left.
 */
onMounted(() => {
    void ensureViewGroupsLoaded();
});

/**
 * The bottom bar goes while the keyboard is up, and the writing tools take its place for an editor
 * (`MobileKeyboardBar`). `--mobile-bar` is what every screen leaves free at the bottom: the tools and
 * any panel standing in for the keyboard, nothing while typing anywhere else, the bar otherwise.
 */
const stopKeyboard = watchKeyboard();
const bottomRoom = computed(() => {
    if (keyboardBarShown.value) {
        return keyboardPanel.value
            ? `calc(var(--mobile-sheet-handle) + var(--mobile-tools) + ${panelHeight.value - panelPull.value}px)`
            : "var(--mobile-tools)";
    }
    return typing.value ? "0px" : "var(--mobile-bar-height)";
});

/** A panel belongs to the page it was opened on, and goes when anything else comes forward. */
watch([mobileScreen, () => frontTab.value?.id], closePanel);

/**
 * The screens whose job is to open something — Browse, Search, Activity, a plugin's view — come away
 * when they have: the page comes forward as soon as the tab in front changes. The workspace and tab screens say for themselves where they go: a tab
 * row and a workspace tile both lead to the page, but reordering or closing there must not.
 */
watch(
    () => frontTab.value?.id,
    () => {
        if (awayScreens.has(mobileScreen.value)) {
            showScreen("page");
        }
    }
);

/**
 * Opening a notification closes the centre — that is the store's own signal that what it pointed at is
 * now in front — and a notification that opens nothing new still means "I am done here".
 */
/**
 * A preview tab left by the desktop is kept once it is in front here: the phone opens nothing as a
 * preview (`openInLayout`), and a tab that a later desktop click could still replace is the confusion
 * that rule removes.
 */
watch(
    () => frontTab.value,
    (tab) => {
        if (tab?.preview) {
            promoteTab(tab.id);
        }
    },
    { immediate: true }
);

watch(centreOpen, (open) => {
    if (!open && mobileScreen.value === "activity") {
        showScreen("page");
    }
});

/**
 * Whether the last move was back out of "All" to the workspace screen, which slides the list away to
 * the right instead of fading it. Read synchronously, so the transition sees it for the move it is.
 */
const back = ref(false);
watch(
    mobileScreen,
    (now, before) => {
        back.value = before === "workspaces" && now === "workspace";
    },
    { flush: "sync" }
);

onBeforeUnmount(() => {
    // Back to the desktop's shell, e.g. a window widened past the breakpoint: nothing of this carries over.
    mobileScreen.value = "page";
    barsHidden.value = false;
    stopKeyboard();
});
</script>

<template>
    <!--
        The lengths every piece of this shell is placed by. The header matches the desktop pane's top
        bar (`--note-head`), and the bar adds the phone's gesture area under its 56px, which is zero in
        a browser and the home indicator on a device drawn edge to edge. `--mobile-bar` is the room the
        screens leave at the bottom (`bottomRoom`); the bar's own height is `--mobile-bar-height`, and
        the writing tools over the keyboard are `--mobile-tools`.
    -->
    <div
        class="relative h-full overflow-hidden bg-background text-foreground [--mobile-bar-height:calc(3.5rem+var(--mobile-safe-bottom))] [--mobile-head:var(--note-head)] [--mobile-safe-bottom:env(safe-area-inset-bottom,0px)] [--mobile-sheet-handle:1.25rem] [--mobile-tools:2.75rem]"
        :style="{ '--mobile-bar': bottomRoom }"
        :data-keyboard="typing || undefined"
        data-testid="mobile-shell"
        :data-screen="mobileScreen"
    >
        <MobilePage
            :class="mobileScreen === 'page' ? '' : 'invisible'"
            :inert="mobileScreen !== 'page'"
            :aria-hidden="mobileScreen === 'page' ? undefined : 'true'"
        />
        <MobileHeader v-show="mobileScreen === 'page'" />

        <!-- Up from the bar for the bar's own places; sideways for "All", which is a step further in
             from the workspace screen and goes back the way it came. Transform and opacity only, so
             the compositor runs them and nothing is laid out per frame. -->
        <Transition
            enter-active-class="transition duration-200 ease-out motion-reduce:transition-none"
            :leave-active-class="
                back
                    ? 'z-15 transition duration-200 ease-in motion-reduce:transition-none'
                    : 'transition duration-150 ease-in motion-reduce:transition-none'
            "
            :enter-from-class="
                mobileScreen === 'workspaces' ? 'translate-x-full' : back ? '' : 'translate-y-3 opacity-0'
            "
            :leave-to-class="back ? 'translate-x-full' : 'opacity-0'"
        >
            <MobileBrowse v-if="mobileScreen === 'browse'" />
            <MobileTabs v-else-if="mobileScreen === 'tabs'" />
            <MobileWorkspace v-else-if="mobileScreen === 'workspace'" />
            <MobileWorkspaces v-else-if="mobileScreen === 'workspaces'" />
            <MobileActivity v-else-if="mobileScreen === 'activity'" />
            <MobileSearch v-else-if="mobileScreen === 'search'" />
            <MobileView v-else-if="mobileScreen === 'view'" />
        </Transition>

        <MobileBar />
        <MobileKeyboardBar />
        <MobileSearchDialog />
    </div>
</template>
