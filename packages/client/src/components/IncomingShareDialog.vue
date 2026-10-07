<script setup lang="ts">
import ContainerQuickPick from "@/components/ContainerQuickPick.vue";
import { openContainer } from "@/components/search/navigate";
import {
    finishIncomingShare,
    sharedFiles,
    sharedText,
    watchIncomingShares,
    type IncomingShare
} from "@/lib/native-share";
import { addDropped } from "@/components/sidebar/uploads";
import { ensureContainer } from "@/state/containers";
import { placeShare, shareTargetTypes } from "@/state/plugins";
import { BottomSheet } from "@note/ui/sheet";
import { FileIcon, LoaderCircle } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { toast } from "vue-sonner";

/**
 * Where something shared from another app goes — Android's share sheet, "Note" (2026-09-25).
 *
 * The app hands the shell what was shared (`lib/native-share.ts`); this shows it and asks one
 * question, *where*, with the picker the rest of the shell uses to choose a container — narrowed to
 * the types that declare they take a share (the manifest's `share`) and loaded an `acceptShare` to do
 * it. Files shared into a folder become what they are, exactly as a drop on the tree makes them.
 * Everything else is the chosen type's business: a page adds it at the end, a folder saves
 * the files and makes a page of the text, a room and a mail account start a **draft** — nothing here sends anything. The result opens, so the person sees
 * where it went and can carry on there.
 *
 * Closing the panel without choosing drops the share, and the app deletes its copy of the files.
 * One share at a time; a second that arrives meanwhile waits its turn.
 */

const queue = ref<IncomingShare[]>([]);
const current = computed(() => queue.value[0]);
const placing = ref(false);

const open = computed({
    get: () => current.value !== undefined,
    set: (value: boolean) => {
        if (!value && current.value && !placing.value) {
            done(current.value);
        }
    }
});

const needs = computed(() => {
    const share = current.value;
    if (!share) {
        return [];
    }
    return [...(sharedText(share) ? (["text"] as const) : []), ...(share.files.length > 0 ? (["files"] as const) : [])];
});

const targets = computed(() =>
    shareTargetTypes().filter((target) => needs.value.every((need) => target.accepts.includes(need)))
);

const targetTypes = computed(() => targets.value.map((target) => target.type));

const preview = computed(() => (current.value ? sharedText(current.value) : ""));

function size(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    const units = ["KB", "MB", "GB"];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

function done(share: IncomingShare): void {
    finishIncomingShare(share.id);
    queue.value = queue.value.filter((entry) => entry.id !== share.id);
}

async function place(containerId: string): Promise<void> {
    const share = current.value;
    if (!share || placing.value) {
        return;
    }
    placing.value = true;
    try {
        const files = await sharedFiles(share);
        const text = sharedText(share);
        let open: string | undefined;
        if (files.length > 0 && (await ensureContainer(containerId)).type === "directory") {
            // Into a folder, files go the way a drop on the tree takes them (`addDropped`): a `.md`
            // becomes a page, an `.excalidraw` a drawing, the rest files. The folder's own
            // `acceptShare` only knows how to store a file, so it gets the text alone, if any.
            const added = await addDropped(
                containerId,
                files.map((file) => ({ kind: "file", file }))
            );
            if (added.made.length === 0) {
                // Nothing went in, and `addDropped` has said why; the share stays, to try elsewhere.
                return;
            }
            open = added.made.length === 1 ? added.made[0] : containerId;
            if (text.trim()) {
                open = (await placeShare(containerId, { text, subject: share.subject, files: [] })).open ?? open;
            }
        } else {
            open = (await placeShare(containerId, { text, subject: share.subject, files })).open;
        }
        done(share);
        toast.success(files.length > 1 ? `Saved ${files.length} files` : "Saved");
        if (open) {
            await openContainer(open);
        }
    } catch (error) {
        toast.error("Could not save what was shared", {
            description: error instanceof Error ? error.message : String(error)
        });
    } finally {
        placing.value = false;
    }
}

let stop: (() => void) | undefined;
onMounted(() => {
    stop = watchIncomingShares((share) => {
        queue.value = [...queue.value, share];
    });
});
onBeforeUnmount(() => stop?.());
</script>

<template>
    <BottomSheet v-model:open="open" title="Save to Note" show-title full>
        <div v-if="current" class="flex min-h-0 flex-1 flex-col gap-3 px-4 pb-3" data-testid="incoming-share">
            <div class="flex flex-col gap-2 rounded-lg border border-border bg-muted/40 p-3 text-sm">
                <p v-if="preview" class="line-clamp-4 whitespace-pre-wrap break-words">{{ preview }}</p>
                <ul v-if="current.files.length > 0" class="flex flex-col gap-1">
                    <li
                        v-for="file in current.files.slice(0, 4)"
                        :key="file.url"
                        class="flex min-w-0 items-center gap-2 text-muted-foreground"
                    >
                        <FileIcon class="size-4 flex-none" />
                        <span class="truncate">{{ file.name }}</span>
                        <span class="flex-none text-xs">{{ size(file.size) }}</span>
                    </li>
                    <li v-if="current.files.length > 4" class="text-xs text-muted-foreground">
                        and {{ current.files.length - 4 }} more
                    </li>
                </ul>
            </div>

            <p v-if="targets.length === 0" class="text-sm text-muted-foreground">
                Nothing installed can take this. A page, a folder, a chat room or a mail account can, once their plugins
                have loaded.
            </p>
            <template v-else>
                <div v-if="placing" class="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                    <LoaderCircle class="size-4 animate-spin" />
                    Saving…
                </div>
                <ContainerQuickPick
                    v-else
                    variant="fill"
                    :types="targetTypes"
                    placeholder="Where should it go?"
                    @pick="place"
                    @close="open = false"
                />
            </template>
        </div>
    </BottomSheet>
</template>
