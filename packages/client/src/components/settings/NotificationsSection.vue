<script setup lang="ts">
import { Switch } from "@note/ui/switch";
import { api } from "@/state/auth";
import {
    ensureMutesLoaded,
    ensureNotificationsLoaded,
    isMuted,
    mutes,
    notifications,
    setMuted
} from "@/state/notifications";
import { logger } from "@/lib/logger";
import { workflowIdOfSource, workflowNotificationSource } from "@note/protocol";
import { computed, onMounted, ref } from "vue";

/**
 * Per-workflow notification mutes (Note.md §9, ADR 0167).
 *
 * A workflow's `notify` step is the only thing that sends a notification, and each workflow is its own
 * source — so the one question worth a switch is "should this workflow still be able to interrupt me".
 * Deleting the step is the direct answer; this is for when that is not yours to do (a shared workflow)
 * or not what you want (a workflow that does other work worth keeping).
 *
 * Muting drops what the workflow sends; the run still happens and still shows the step as done.
 *
 * The workflows offered are every one this account can read (`GET /api/notifications/sources` — not
 * search, whose instance-wide scan gave up before it reached them), plus any that have already sent
 * something or are already muted: the second list is what keeps a mute on a workflow that has since
 * gone out of reach (deleted, unshared) removable rather than invisible.
 */
const saving = ref(false);
const found = ref(new Map<string, string>());
/** `null` while loading, and for an id that could not be opened: shown as such rather than as a raw uuid. */
const titles = ref(new Map<string, string | null>());
const loading = ref(true);

onMounted(async () => {
    void ensureMutesLoaded();
    void ensureNotificationsLoaded();
    try {
        const sources = await api.notificationSources();
        found.value = new Map(sources.map((source) => [source.workflowId, source.title]));
    } catch (error) {
        logger.warn("could not list workflows for the notification settings", error);
    } finally {
        loading.value = false;
    }
});

/** Workflow ids named by a mute or a received notification but not among the readable workflows. */
const mentioned = computed(() => {
    const ids = new Set<string>();
    for (const source of [...mutes.value.map((mute) => mute.source), ...notifications.value.map((n) => n.source)]) {
        const id = workflowIdOfSource(source);
        if (id && !found.value.has(id)) {
            ids.add(id);
        }
    }
    return [...ids];
});

async function resolveTitle(id: string): Promise<void> {
    if (titles.value.has(id)) {
        return;
    }
    titles.value = new Map(titles.value).set(id, null);
    try {
        const container = await api.getContainer(id);
        titles.value = new Map(titles.value).set(id, container.title);
    } catch {
        // Deleted, or no longer shared with this account. The row stays so the mute can be removed.
    }
}

const workflows = computed(() => {
    const rows = [...found.value].map(([id, title]) => ({ id, title: title || "Untitled workflow", reachable: true }));
    for (const id of mentioned.value) {
        void resolveTitle(id);
        const title = titles.value.get(id);
        rows.push({ id, title: title || "A workflow you can no longer open", reachable: Boolean(title) });
    }
    return rows.sort((a, b) => a.title.localeCompare(b.title));
});

async function toggle(workflowId: string, muted: boolean): Promise<void> {
    saving.value = true;
    try {
        await setMuted(workflowNotificationSource(workflowId), "*", muted);
    } finally {
        saving.value = false;
    }
}
</script>

<template>
    <div class="flex flex-col gap-3">
        <div>
            <h3 class="text-sm font-medium">Workflows</h3>
            <p class="mt-1 text-xs text-muted-foreground">
                Only a workflow's Notify step sends notifications. Muting a workflow stops what it sends from reaching
                the notification centre — the workflow still runs.
            </p>
        </div>

        <p v-if="loading && workflows.length === 0" class="text-sm text-muted-foreground">Looking for workflows…</p>
        <p
            v-else-if="workflows.length === 0"
            class="text-sm text-muted-foreground"
            data-testid="notification-no-workflows"
        >
            No workflows yet. A workflow with a Notify step is what puts something here.
        </p>

        <div
            v-for="workflow in workflows"
            :key="workflow.id"
            class="flex items-center gap-3 rounded-lg border px-4 py-3"
            data-testid="notification-mute-workflow"
            :data-workflow="workflow.id"
        >
            <p class="min-w-0 flex-1 truncate text-sm" :class="workflow.reachable ? '' : 'text-muted-foreground'">
                {{ workflow.title }}
            </p>
            <Switch
                :model-value="isMuted(workflowNotificationSource(workflow.id))"
                :disabled="saving"
                :aria-label="`Mute ${workflow.title}`"
                @update:model-value="toggle(workflow.id, $event)"
            />
        </div>
    </div>
</template>
