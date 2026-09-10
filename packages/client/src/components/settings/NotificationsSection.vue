<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Switch } from "@note/ui/switch";
import {
    ensureMutesLoaded,
    ensureNotificationsLoaded,
    isMuted,
    mutes,
    notifications,
    setMuted
} from "@/state/notifications";
import { loadedPlugins } from "@/state/plugins";
import { X } from "@lucide/vue";
import { computed, onMounted, ref } from "vue";

/**
 * Per-source, per-kind notification mutes (Note.md §9).
 *
 * Mostly a way back from a decision, rather than a way to stop being interrupted: since ADR 0053 the
 * only thing that notifies is a workflow the user drew, and deleting the `notify` node is the direct
 * answer. This is what remains for the cases where it is not — a shared workflow, a source that turns
 * out to be noisier than it looked.
 *
 * What a source can notify about is not enumerable in advance — `kind` is the emitter's own text — so
 * the switch offered here is the one rule that can be written without knowing them: `kind: "*"`, the
 * whole source. Specific rules are listed below it so that a rule set elsewhere can be undone, but
 * there is no field for typing one in: guessing a source's kind strings is not a settings dialog's
 * job, and a wrong guess silences nothing while looking as though it did.
 *
 * The sources offered are what this shell knows of: the platform itself, the plugins whose code is
 * loaded, and any other source that has already sent something or is already muted — a backend-only
 * plugin (D9) has no bundle to load and would otherwise never appear.
 */
const saving = ref(false);

onMounted(() => {
    void ensureMutesLoaded();
    // Only for the source list: a plugin with no frontend is invisible to the registry this shell
    // holds, but a notification it sent names it.
    void ensureNotificationsLoaded();
});

const sources = computed(() => {
    const known = new Map<string, string>();
    for (const plugin of loadedPlugins.value) {
        known.set(plugin.id, plugin.name || plugin.id);
    }
    for (const mute of mutes.value) {
        known.set(mute.source, known.get(mute.source) ?? mute.source);
    }
    for (const notification of notifications.value) {
        known.set(notification.source, known.get(notification.source) ?? notification.source);
    }
    known.delete("shell");
    const listed = [...known].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
    // The platform's own notices come first because they are the ones nobody installed.
    return [{ id: "shell", name: "Note itself" }, ...listed];
});

/** Rules narrower than a whole source. Nothing here creates them; this is how they are removed. */
const specific = computed(() =>
    mutes.value
        .filter((mute) => mute.kind !== "*")
        .sort((a, b) => a.source.localeCompare(b.source) || a.kind.localeCompare(b.kind))
);

async function toggle(source: string, kind: string, muted: boolean): Promise<void> {
    saving.value = true;
    try {
        await setMuted(source, kind, muted);
    } finally {
        saving.value = false;
    }
}
</script>

<template>
    <div class="flex flex-col gap-6">
        <section class="flex flex-col gap-3">
            <div>
                <h3 class="text-sm font-medium">Sources</h3>
                <p class="mt-1 text-xs text-muted-foreground">
                    Muting a source stops it reaching the notification centre. Nothing is deleted on the way — the
                    workflow still runs, it just stops interrupting.
                </p>
            </div>

            <div
                v-for="source in sources"
                :key="source.id"
                class="flex items-center gap-3 rounded-lg border px-4 py-3"
                data-testid="notification-mute-source"
                :data-source="source.id"
            >
                <div class="min-w-0 flex-1">
                    <p class="text-sm">{{ source.name }}</p>
                    <p class="select-text truncate font-mono text-xs text-muted-foreground">{{ source.id }}</p>
                </div>
                <Switch
                    :model-value="isMuted(source.id)"
                    :disabled="saving"
                    :aria-label="`Mute ${source.name}`"
                    @update:model-value="toggle(source.id, '*', $event)"
                />
            </div>
        </section>

        <section class="flex flex-col gap-3">
            <div>
                <h3 class="text-sm font-medium">Muted kinds</h3>
                <p class="mt-1 text-xs text-muted-foreground">
                    Rules for a single kind of notification rather than a whole source. They can be removed here; adding
                    one means naming a kind only the plugin knows, so it is set through the API instead.
                </p>
            </div>

            <p v-if="specific.length === 0" class="text-sm text-muted-foreground">No single-kind rules are set.</p>

            <div
                v-for="mute in specific"
                :key="`${mute.source}/${mute.kind}`"
                class="flex items-center gap-3 rounded-lg border px-4 py-2"
                data-testid="notification-mute-kind"
            >
                <span class="min-w-0 flex-1 select-text truncate font-mono text-xs"
                    >{{ mute.source }} · {{ mute.kind }}</span
                >
                <Button
                    size="icon-xs"
                    variant="ghost"
                    :disabled="saving"
                    :aria-label="`Stop muting ${mute.kind} from ${mute.source}`"
                    @click="toggle(mute.source, mute.kind, false)"
                >
                    <X />
                </Button>
            </div>
        </section>
    </div>
</template>
