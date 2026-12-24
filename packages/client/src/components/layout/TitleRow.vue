<script setup lang="ts">
import { answeringOffline } from "@/lib/api";
import { controlsInset, controlsOnLeft } from "@/lib/window-controls";
import { place } from "@/state/place";
import { reachability } from "@/state/reachability";
import { revealInSidebar } from "@/state/shell";
import { computed } from "vue";

/**
 * The row along the top of the window that macOS' buttons sit in (ADR 0002).
 *
 * They are wider than the rail under them, so there is no column they fit over: they need a row, and
 * a row that is there anyway says where the focused tab is. A folder in the path shows itself in the
 * sidebar; everything else moves the window.
 *
 * As tall as the app says its buttons' strip is. Nothing at all on any other platform, in a browser, or
 * in full screen, where macOS takes the buttons away and the panes get the room back.
 */

/** More folders than this and the ones in the middle become a single "…". */
const mostFolders = 3;

const folders = computed(() => {
    const all = place.value.folders;
    return all.length > mostFolders ? [all[0]!, undefined, all.at(-1)!] : all;
});

const offline = computed(() => {
    if (reachability.value !== "offline") {
        return undefined;
    }
    return answeringOffline.value ? "Offline — changes are queued" : "Offline";
});
</script>

<template>
    <!-- Equal columns either side keep the path in the middle of the window until it needs their room. -->
    <header
        v-if="controlsOnLeft"
        class="app-drag grid shrink-0 items-center border-b text-xs text-muted-foreground select-none"
        :style="{
            height: `${controlsInset.height}px`,
            gridTemplateColumns: `minmax(${controlsInset.width}px, 1fr) minmax(0, auto) minmax(${offline ? 'max-content' : '0.75rem'}, 1fr)`
        }"
        data-testid="title-row"
    >
        <nav class="col-start-2 flex min-w-0 items-center gap-1.5 px-2" aria-label="Where this is">
            <span class="max-w-48 shrink-0 truncate" data-testid="title-row-workspace">
                {{ place.workspace ?? "Note" }}
            </span>
            <template v-if="place.title">
                <span class="shrink-0" aria-hidden="true">›</span>
                <!-- The folders give way long before the title does. -->
                <template v-for="(folder, index) in folders" :key="folder?.id ?? index">
                    <button
                        v-if="folder"
                        type="button"
                        class="app-no-drag max-w-40 min-w-8 shrink-[1000] truncate rounded-sm hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        :aria-label="`Show ${folder.title} in the sidebar`"
                        data-testid="title-row-folder"
                        @click="revealInSidebar(folder.id)"
                    >
                        {{ folder.title }}
                    </button>
                    <span v-else class="shrink-0">…</span>
                    <span class="shrink-0" aria-hidden="true">/</span>
                </template>
                <span class="min-w-0 truncate font-medium text-foreground" data-testid="title-row-title">
                    {{ place.title }}
                </span>
            </template>
        </nav>
        <span
            v-if="offline"
            class="col-start-3 justify-self-end px-3 whitespace-nowrap"
            data-testid="title-row-offline"
        >
            {{ offline }}
        </span>
    </header>
</template>
