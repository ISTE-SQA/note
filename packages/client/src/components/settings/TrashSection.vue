<script setup lang="ts">
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import { requestConfirmation } from "@/state/confirm";
import { containerIcon } from "@/components/sidebar/icons";
import { Button } from "@note/ui/button";
import { Skeleton } from "@note/ui/skeleton";
import type { TrashEntry } from "@note/protocol";
import { Trash2, Undo2 } from "@lucide/vue";
import { computed, onMounted, ref } from "vue";
import { toast } from "vue-sonner";

/**
 * The trash (ADR 0123).
 *
 * **In settings rather than in the sidebar, deliberately.** This is an emergency restore: the thing
 * you open having just realised something is gone. A trash one click away from everything people do
 * all day is a different feature, with a different failure — it becomes a place things are *filed*,
 * and then a week later they are not there any more.
 *
 * **One entry per delete, not per container.** Sending a folder of five hundred things to the trash
 * is one row here with the count beside it, because a list of five hundred rows is not something
 * anybody restores from. The server does that grouping: `deleted_by` is set on the subject of the
 * delete and on nothing else.
 *
 * **Never held offline.** The list is a `server` route in the desktop's offline map, and that is a
 * decision: a copy taken at the last walk would offer to restore what has since been purged while
 * omitting whatever was deleted after it, and an emergency tool that is confidently out of date is
 * worse than one that says it needs the server.
 */

const entries = ref<TrashEntry[]>([]);
const retentionDays = ref(7);
const loading = ref(true);
const busy = ref(false);
const problem = ref<string | undefined>(undefined);

const empty = computed(() => !loading.value && entries.value.length === 0);

async function load(): Promise<void> {
    loading.value = true;
    problem.value = undefined;
    try {
        const page = await api.trash({ limit: 100 });
        entries.value = page.items;
        retentionDays.value = page.retentionDays;
    } catch (error) {
        logger.warn("could not read the trash", error);
        problem.value = "Could not load the trash.";
    } finally {
        loading.value = false;
    }
}

async function restore(entry: TrashEntry): Promise<void> {
    busy.value = true;
    try {
        const back = await api.restoreContainer(entry.container.id);
        // Said rather than assumed: a restore whose original parent has been purged attaches to the
        // nearest surviving ancestor, and somebody looking for it where it used to be would not find
        // it. The server decides; this is where the person hears about it.
        toast.success(
            back.parentId === entry.container.parentId
                ? `Restored “${entry.container.title || "Untitled"}”.`
                : `Restored “${entry.container.title || "Untitled"}”. Where it was is gone, so it went to the nearest folder that is still there.`
        );
        await load();
    } catch (error) {
        logger.warn("could not restore a container", error);
        toast.error(error instanceof Error ? error.message : "Could not restore that.");
    } finally {
        busy.value = false;
    }
}

async function purge(entry: TrashEntry): Promise<void> {
    const name = entry.container.title || "Untitled";
    const agreed = await requestConfirmation(`Delete “${name}” for good?`, {
        description:
            entry.contained > 0
                ? `It and the ${entry.contained} container${entry.contained === 1 ? "" : "s"} inside it are deleted permanently. This cannot be undone.`
                : "It is deleted permanently. This cannot be undone.",
        confirmLabel: "Delete permanently"
    });
    if (!agreed) {
        return;
    }
    busy.value = true;
    try {
        await api.purgeContainer(entry.container.id);
        await load();
    } catch (error) {
        logger.warn("could not purge a container", error);
        toast.error("Could not delete that.");
    } finally {
        busy.value = false;
    }
}

async function emptyAll(): Promise<void> {
    const total = entries.value.reduce((sum, entry) => sum + 1 + entry.contained, 0);
    const agreed = await requestConfirmation("Empty the trash?", {
        description: `${total} container${total === 1 ? "" : "s"} will be deleted permanently. This cannot be undone.`,
        confirmLabel: "Empty trash"
    });
    if (!agreed) {
        return;
    }
    busy.value = true;
    try {
        const result = await api.emptyTrash();
        toast.success(`Deleted ${result.purged} container${result.purged === 1 ? "" : "s"}.`);
        await load();
    } catch (error) {
        logger.warn("could not empty the trash", error);
        toast.error("Could not empty the trash.");
    } finally {
        busy.value = false;
    }
}

/** "in 5 days", "tomorrow", "any moment now" — the number is what the row is actually about. */
function remaining(entry: TrashEntry): string {
    const days = Math.ceil((new Date(entry.purgeAt).getTime() - Date.now()) / 86_400_000);
    if (days <= 0) {
        return "due to be deleted";
    }
    return days === 1 ? "deleted tomorrow" : `deleted in ${days} days`;
}

function when(value: string): string {
    return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

onMounted(load);
</script>

<template>
    <section class="flex flex-col gap-6" data-testid="trash-section">
        <div>
            <h2 class="text-lg font-medium">Trash</h2>
            <p class="mt-1 text-sm text-muted-foreground">
                What you have deleted, and what went with it. Anything here is deleted for good
                {{ retentionDays }} days after it was put in — this is somewhere to look when something has gone
                missing, not somewhere to keep things.
            </p>
        </div>

        <p v-if="problem" class="select-text text-sm text-destructive">{{ problem }}</p>

        <div v-if="loading" class="flex flex-col gap-2">
            <Skeleton v-for="n in 3" :key="n" class="h-14 w-full" />
        </div>

        <p v-else-if="empty" class="text-sm text-muted-foreground" data-testid="trash-empty">The trash is empty.</p>

        <template v-else>
            <ul class="flex flex-col gap-2">
                <li
                    v-for="entry in entries"
                    :key="entry.container.id"
                    class="flex items-center gap-3 rounded-lg border p-3"
                    :data-testid="`trash-entry-${entry.container.id}`"
                >
                    <component :is="containerIcon(entry.container)" class="size-4 shrink-0 text-muted-foreground" />
                    <div class="min-w-0 flex-1">
                        <div class="truncate text-sm font-medium">
                            {{ entry.container.title || "Untitled" }}
                        </div>
                        <div class="truncate text-xs text-muted-foreground">
                            <template v-if="entry.path.length > 0">{{ entry.path.join(" / ") }} · </template>
                            <template v-if="entry.contained > 0"> with {{ entry.contained }} inside · </template>
                            {{ when(entry.deletedAt) }} · {{ remaining(entry) }}
                        </div>
                    </div>
                    <Button
                        size="sm"
                        variant="outline"
                        :disabled="busy"
                        :data-testid="`trash-restore-${entry.container.id}`"
                        @click="restore(entry)"
                    >
                        <Undo2 class="size-3.5" />
                        Restore
                    </Button>
                    <Button
                        size="sm"
                        variant="ghost"
                        class="text-destructive hover:text-destructive"
                        :disabled="busy"
                        :data-testid="`trash-purge-${entry.container.id}`"
                        @click="purge(entry)"
                    >
                        <Trash2 class="size-3.5" />
                        Delete
                    </Button>
                </li>
            </ul>

            <div>
                <Button variant="destructive" :disabled="busy" data-testid="trash-empty-all" @click="emptyAll">
                    <Trash2 class="size-4" />
                    Empty trash
                </Button>
            </div>
        </template>
    </section>
</template>
