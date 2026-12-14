<script setup lang="ts">
import ContainerSearchPanel from "@/components/search/ContainerSearchPanel.vue";
import { closeContainerSearch, peekContainerSearchPanel } from "@/state/container-search";
import { frontTab } from "@/state/mobile";
import { tabViewKey } from "@/state/view-state";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { computed } from "vue";

/**
 * `Ctrl+F` on a phone: the front tab's search panel (ADR 0059) over the whole screen.
 *
 * The desktop draws it beside the container, and a phone has no beside — at 360px a panel and a
 * container are two unreadable halves — so `EditorPane` does not draw it here and this does. It is
 * the same panel over the same state, keyed by the same view, so the term and the results survive a
 * close exactly as they do on the desktop. Opened from the header's menu (`MobileHeader`).
 */
const key = computed(() => {
    const tab = frontTab.value;
    return tab && tab.containerId !== null ? tabViewKey(tab.id) : undefined;
});

const open = computed({
    get: () => (key.value ? peekContainerSearchPanel(key.value)?.open.value === true : false),
    set: (value: boolean) => {
        if (!value && key.value) {
            closeContainerSearch(key.value);
        }
    }
});
</script>

<template>
    <Dialog v-model:open="open">
        <!-- The panel's own header has the close button, so the dialog's is off. -->
        <DialogContent
            v-if="key && frontTab?.containerId"
            class="inset-0 top-0 left-0 flex h-dvh max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none border-0 p-0 pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)] shadow-none data-[state=closed]:zoom-out-100 data-[state=open]:zoom-in-100 sm:max-w-none"
            :show-close-button="false"
            data-phone-own
            data-testid="mobile-search-dialog"
        >
            <DialogHeader class="sr-only">
                <DialogTitle>Search</DialogTitle>
                <DialogDescription>Find in this container.</DialogDescription>
            </DialogHeader>
            <ContainerSearchPanel :view-key="key" :container-id="frontTab.containerId" screen />
        </DialogContent>
    </Dialog>
</template>
