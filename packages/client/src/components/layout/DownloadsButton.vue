<script setup lang="ts">
import { formatBytes } from "@/lib/offline";
import { controlsInset, controlsOnLeft, reserveBesideControls } from "@/lib/window-controls";
import {
    cancelDownload,
    clearAllDownloads,
    clearDownload,
    downloads,
    downloadsOpen,
    inProgress,
    justStarted,
    openDownload,
    overallProgress,
    revealDownload,
    type DownloadEntry
} from "@/state/downloads";
import { Button } from "@note/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@note/ui/popover";
import { Progress } from "@note/ui/progress";
import { ScrollArea } from "@note/ui/scroll-area";
import { RelativeTime } from "@note/ui/time";
import {
    ArrowDownToLine,
    File,
    FileArchive,
    FileCode,
    FileImage,
    FileMusic,
    FileSpreadsheet,
    FileText,
    FileVideoCamera,
    FolderOpen,
    X
} from "@lucide/vue";
import { computed, onBeforeUnmount, watch, type Component } from "vue";

/**
 * The downloads button beside the window controls, and the list it opens (ADR 0194).
 *
 * Chrome's, on purpose: a download appears here as it starts and the list opens by itself to show it,
 * a finished one opens with a click or is shown in its folder, and the button is not there at all
 * until something has been downloaded — and goes again once the list is cleared.
 *
 * **Where it sits.** Fixed to the top edge of the window, at the right, left of the platform's own
 * buttons where they are on the right. It floats the way those buttons do, and the tab strip under it
 * makes room for both (`besideControls` in `lib/window-controls.ts`) — one button in one place, rather
 * than one per strip that would each have to agree which of them owns the open popup.
 *
 * **Opening by itself does not take the focus.** A download starts from a click somewhere, often in
 * the middle of typing; the popup shows what happened and leaves the keyboard where it was. If nobody
 * reaches for it, it closes again after a few seconds.
 */

/** The button's column: a 28px button with the tab strip's own 6px either side. */
const width = 40;
/** How long a popup that opened by itself stays, if nobody points at it. */
const lingerMs = 5000;

const visible = computed(() => downloads.value.length > 0);

watch(visible, (shown) => reserveBesideControls(shown ? width : 0), { immediate: true });
onBeforeUnmount(() => reserveBesideControls(0));

let lingering: ReturnType<typeof setTimeout> | undefined;

function stopLingering(): void {
    clearTimeout(lingering);
    lingering = undefined;
}

watch(justStarted, (id) => {
    stopLingering();
    if (id) {
        lingering = setTimeout(() => {
            if (justStarted.value === id) {
                downloadsOpen.value = false;
            }
        }, lingerMs);
    }
});

watch(downloadsOpen, (open) => {
    if (!open) {
        stopLingering();
        justStarted.value = undefined;
    }
});

onBeforeUnmount(stopLingering);

/** Somebody reached for it: it is theirs now, and stays until they close it. */
function claim(): void {
    stopLingering();
    justStarted.value = undefined;
}

function onOpenAutoFocus(event: Event): void {
    if (justStarted.value) {
        event.preventDefault();
    }
}

const finishedCount = computed(() => downloads.value.length - inProgress.value.length);

/** The ring around the button while something is arriving: its circumference, and how much is drawn. */
const ringRadius = 13;
const ringLength = 2 * Math.PI * ringRadius;
const ringOffset = computed(() => ringLength * (1 - (overallProgress.value ?? 0.25)));

const buttonLabel = computed(() =>
    inProgress.value.length > 0 ? `Downloads, ${inProgress.value.length} in progress` : "Downloads"
);

const iconsByExtension: [RegExp, Component][] = [
    [/\.(png|jpe?g|gif|webp|svg|bmp|ico|heic|avif|tiff?)$/i, FileImage],
    [/\.(mp4|mov|mkv|webm|avi|m4v)$/i, FileVideoCamera],
    [/\.(mp3|wav|flac|ogg|m4a|aac|opus)$/i, FileMusic],
    [/\.(zip|tar|gz|tgz|7z|rar|bz2|xz)$/i, FileArchive],
    [/\.(csv|xlsx?|ods|tsv)$/i, FileSpreadsheet],
    [/\.(js|ts|json|html?|css|py|java|c|cpp|rs|go|sh|xml|ya?ml)$/i, FileCode],
    [/\.(pdf|docx?|odt|rtf|txt|md|pptx?|odp)$/i, FileText]
];

function iconOf(entry: DownloadEntry): Component {
    return iconsByExtension.find(([pattern]) => pattern.test(entry.filename))?.[1] ?? File;
}

/** Whether there is a file on disk to open or to show. */
function hasFile(entry: DownloadEntry): boolean {
    return entry.state === "completed" && entry.missing !== true;
}

function statusOf(entry: DownloadEntry): string {
    switch (entry.state) {
        case "progressing":
            return entry.totalBytes > 0
                ? `${formatBytes(entry.receivedBytes)} of ${formatBytes(entry.totalBytes)}`
                : formatBytes(entry.receivedBytes);
        case "completed":
            return entry.missing ? "Deleted" : formatBytes(entry.totalBytes || entry.receivedBytes);
        case "cancelled":
            return "Cancelled";
        case "interrupted":
            return "Failed";
    }
}

function percentOf(entry: DownloadEntry): number | undefined {
    return entry.totalBytes > 0 ? Math.min(100, (entry.receivedBytes / entry.totalBytes) * 100) : undefined;
}
</script>

<template>
    <!--
        `z-40`: over the panes and their tab strips, under every popup and dialog (50) — a dialog is in
        front of everything in the window, and this is part of the window.
    -->
    <div
        v-if="visible"
        class="app-no-drag fixed z-40 flex h-10 w-10 items-center justify-center"
        :style="{ top: `${controlsOnLeft ? controlsInset.height : 0}px`, right: 'var(--note-controls-right, 0px)' }"
        data-testid="downloads"
    >
        <Popover v-model:open="downloadsOpen">
            <PopoverTrigger
                class="relative flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none data-[state=open]:bg-accent data-[state=open]:text-accent-foreground"
                :aria-label="buttonLabel"
                data-tip="Downloads"
                data-tip-side="bottom"
                data-testid="downloads-button"
            >
                <ArrowDownToLine class="size-4" :class="inProgress.length > 0 && 'text-foreground'" />
                <!-- The ring is how far everything still arriving has got, as a browser draws it; an
                     unknown size spins a quarter instead of pretending to a number. -->
                <svg
                    v-if="inProgress.length > 0"
                    class="pointer-events-none absolute inset-0 size-7 -rotate-90"
                    :class="overallProgress === undefined && 'animate-spin'"
                    viewBox="0 0 28 28"
                    aria-hidden="true"
                    data-testid="downloads-ring"
                >
                    <circle cx="14" cy="14" :r="ringRadius" fill="none" stroke-width="2" class="stroke-border" />
                    <circle
                        cx="14"
                        cy="14"
                        :r="ringRadius"
                        fill="none"
                        stroke-width="2"
                        stroke-linecap="round"
                        class="stroke-primary transition-[stroke-dashoffset] duration-300"
                        :stroke-dasharray="ringLength"
                        :stroke-dashoffset="ringOffset"
                    />
                </svg>
            </PopoverTrigger>

            <!--
                As tall as the list, up to 32rem or what floating-ui says is left of the window, whichever
                is less — a download list is glanced at, and should not cover the window it sits in.
                The list scrolls inside that. The bound has to be on the viewport, in a definite length:
                see the note on `NotificationCentre`'s list. The subtraction is the `h-10` header, its
                border and the popover's own two.
            -->
            <PopoverContent
                side="bottom"
                align="end"
                :side-offset="4"
                :collision-padding="8"
                class="flex max-h-[min(var(--reka-popover-content-available-height),32rem)] w-96 flex-col overflow-hidden p-0"
                aria-label="Downloads"
                data-testid="downloads-popup"
                @open-auto-focus="onOpenAutoFocus"
                @pointerenter="claim"
                @focusin="claim"
            >
                <header class="flex h-10 shrink-0 items-center gap-2 border-b pr-1.5 pl-3">
                    <h2 class="flex-1 text-sm font-semibold select-none">Downloads</h2>
                    <Button
                        size="sm"
                        variant="ghost"
                        class="h-7 text-xs"
                        :disabled="finishedCount === 0"
                        data-testid="downloads-clear-all"
                        @click="clearAllDownloads"
                    >
                        Clear all
                    </Button>
                </header>

                <ScrollArea
                    class="scroll-area-bounded min-h-0 flex-1"
                    style="
                        --scroll-area-bound: calc(
                            min(var(--reka-popover-content-available-height), 32rem) - 2.5rem - 3px
                        );
                    "
                >
                    <ul class="py-1" data-testid="downloads-list">
                        <li
                            v-for="entry in downloads"
                            :key="entry.id"
                            class="group relative mx-1 flex items-center gap-1 rounded-md transition-colors hover:bg-accent/60"
                            :class="entry.id === justStarted && 'bg-accent/60'"
                            data-testid="download-row"
                            :data-download-id="entry.id"
                            :data-state="entry.state"
                        >
                            <!-- The row is the "open" action, where there is a file to open. -->
                            <button
                                type="button"
                                class="flex min-w-0 flex-1 items-center gap-3 rounded-md py-2 pr-1 pl-2 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-default"
                                :disabled="!hasFile(entry)"
                                :aria-label="hasFile(entry) ? `Open ${entry.filename}` : entry.filename"
                                data-testid="download-open"
                                @click="openDownload(entry.id)"
                            >
                                <component
                                    :is="iconOf(entry)"
                                    class="size-5 shrink-0"
                                    :class="
                                        hasFile(entry) || entry.state === 'progressing'
                                            ? 'text-muted-foreground'
                                            : 'text-muted-foreground/50'
                                    "
                                />
                                <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                                    <span
                                        class="truncate text-sm"
                                        :class="
                                            !hasFile(entry) &&
                                            entry.state !== 'progressing' &&
                                            'text-muted-foreground line-through decoration-muted-foreground/60'
                                        "
                                        :title="entry.filename"
                                    >
                                        {{ entry.filename }}
                                    </span>
                                    <Progress
                                        v-if="entry.state === 'progressing'"
                                        class="my-1 h-1"
                                        :model-value="percentOf(entry) ?? 0"
                                        :class="percentOf(entry) === undefined && 'animate-pulse'"
                                    />
                                    <span
                                        class="flex min-w-0 items-center gap-1 truncate text-xs"
                                        :class="
                                            entry.state === 'interrupted' ? 'text-destructive' : 'text-muted-foreground'
                                        "
                                        data-testid="download-status"
                                    >
                                        {{ statusOf(entry) }}
                                        <template v-if="entry.state !== 'progressing' && entry.startedAt > 0">
                                            ·
                                            <RelativeTime :value="new Date(entry.startedAt).toISOString()" />
                                        </template>
                                    </span>
                                </span>
                            </button>

                            <div
                                class="flex shrink-0 items-center gap-0.5 pr-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                                :class="entry.id === justStarted && 'opacity-100'"
                            >
                                <Button
                                    v-if="hasFile(entry)"
                                    size="icon-sm"
                                    variant="ghost"
                                    class="size-7"
                                    :aria-label="`Show ${entry.filename} in folder`"
                                    data-tip="Show in folder"
                                    data-testid="download-reveal"
                                    @click="revealDownload(entry.id)"
                                >
                                    <FolderOpen />
                                </Button>
                                <Button
                                    size="icon-sm"
                                    variant="ghost"
                                    class="size-7"
                                    :aria-label="
                                        entry.state === 'progressing'
                                            ? `Cancel ${entry.filename}`
                                            : `Remove ${entry.filename} from the list`
                                    "
                                    :data-tip="entry.state === 'progressing' ? 'Cancel' : 'Remove from list'"
                                    data-testid="download-clear"
                                    @click="
                                        entry.state === 'progressing'
                                            ? cancelDownload(entry.id)
                                            : clearDownload(entry.id)
                                    "
                                >
                                    <X />
                                </Button>
                            </div>
                        </li>
                    </ul>
                </ScrollArea>
            </PopoverContent>
        </Popover>
    </div>
</template>
