<script setup lang="ts">
import PluginSettingsForm from "@/components/settings/PluginSettingsForm.vue";
import { Button } from "@note/ui/button";
import { Switch } from "@note/ui/switch";
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import { requestConfirmation } from "@/state/confirm";
import { pluginFailureFor } from "@/state/plugins";
import type { Plugin } from "@note/protocol";
import { ShieldAlert, ShieldCheck, Trash2, TriangleAlert } from "@lucide/vue";
import { computed, ref } from "vue";
import { toast } from "vue-sonner";

/**
 * One installed plugin. Everything an administrator can do to a plugin short of installing it, which
 * needs a URL and therefore lives one level up.
 *
 * Nothing here is about which build is installed (ADR 0102). The platform adopts a rebuilt plugin on
 * its own and its version is a digest, so a badge would be a hash nobody can read and a refresh button
 * would be a way to ask for something that has already happened.
 */
const props = defineProps<{ plugin: Plugin }>();
const emit = defineEmits<{ changed: [Plugin]; removed: [string] }>();

const busy = ref(false);

/**
 * The registry store's record of a plugin whose *code* would not load, which is a different failure
 * from the registry row being wrong: the row here is fine, the bundle is not, and an administrator
 * looking at this list is the person who can act on it.
 */
const failure = computed(() => pluginFailureFor(props.plugin.id));

/**
 * The key the installation is pinned to (ADR 0233), in groups of four so an administrator can compare
 * it with the fingerprint a publisher gives them.
 */
const fingerprint = computed(() => props.plugin.publisher?.fingerprint.match(/.{1,4}/g)?.join(" ") ?? "");
const signedOn = computed(() =>
    props.plugin.publisher ? new Date(props.plugin.publisher.signedAt).toLocaleDateString() : ""
);

async function run(action: () => Promise<void>): Promise<void> {
    busy.value = true;
    try {
        await action();
    } catch (error) {
        logger.warn(`plugin action failed for ${props.plugin.id}`, error);
        toast.error("The plugin could not be updated", {
            description: error instanceof Error ? error.message : String(error)
        });
    } finally {
        busy.value = false;
    }
}

function setEnabled(enabled: boolean): void {
    void run(async () => {
        emit("changed", await api.updatePlugin(props.plugin.id, { enabled }));
    });
}

function uninstall(): void {
    void run(async () => {
        const confirmed = await requestConfirmation(`Uninstall ${props.plugin.manifest.name}?`, {
            description:
                "Containers created by this plugin are kept, but nothing will render them until it " +
                "is installed again.",
            confirmLabel: "Uninstall"
        });
        if (!confirmed) {
            return;
        }
        await api.uninstallPlugin(props.plugin.id);
        emit("removed", props.plugin.id);
    });
}
</script>

<template>
    <div class="flex flex-col gap-3 rounded-lg border p-4" data-slot="plugin-row">
        <div class="flex items-start gap-3">
            <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-baseline gap-2">
                    <span class="text-sm font-medium">{{ plugin.manifest.name }}</span>
                    <span v-if="!plugin.enabled" class="text-xs text-muted-foreground">disabled</span>
                </div>
                <p v-if="plugin.manifest.description" class="mt-1 text-xs text-muted-foreground">
                    {{ plugin.manifest.description }}
                </p>
                <p class="mt-1 select-text break-all font-mono text-xs text-muted-foreground">{{ plugin.id }}</p>
                <p class="select-text break-all font-mono text-xs text-muted-foreground">{{ plugin.url }}</p>
                <p
                    v-if="plugin.publisher"
                    class="mt-1 flex items-start gap-1.5 text-xs text-muted-foreground"
                    data-slot="plugin-publisher"
                >
                    <ShieldCheck class="mt-0.5 size-3.5 shrink-0" />
                    <span>
                        Signed {{ signedOn }} by key
                        <span class="select-text break-all font-mono">{{ fingerprint }}</span>
                    </span>
                </p>
                <p
                    v-else-if="plugin.publisher === null"
                    class="mt-1 flex items-center gap-1.5 text-xs text-destructive"
                    data-slot="plugin-unsigned"
                >
                    <ShieldAlert class="size-3.5 shrink-0" />
                    Unsigned: nothing checks that an update to this plugin comes from its publisher.
                </p>
            </div>

            <Switch
                :model-value="plugin.enabled"
                :disabled="busy"
                :aria-label="`Enable ${plugin.manifest.name}`"
                @update:model-value="setEnabled($event)"
            />
        </div>

        <p
            v-if="failure"
            class="flex items-start gap-2 rounded-md border border-destructive/40 px-3 py-2 text-xs text-destructive"
        >
            <TriangleAlert class="mt-0.5 size-3.5 shrink-0" />
            <span class="select-text">{{ failure.message }}</span>
        </p>

        <div class="flex flex-wrap gap-2">
            <Button size="sm" variant="ghost" class="text-destructive" :disabled="busy" @click="uninstall">
                <Trash2 class="size-3.5" />
                Uninstall
            </Button>
        </div>

        <!-- Two groups, labelled, because they answer different questions: what this installation
             does, and what I want. Never a default and an override — see the manifest's `settings`. -->
        <div v-if="plugin.manifest.settings?.schema" class="border-t pt-3">
            <p class="pb-2 text-xs font-medium text-muted-foreground">For everyone</p>
            <PluginSettingsForm
                :plugin-id="plugin.id"
                :name="plugin.manifest.name"
                :schema="plugin.manifest.settings?.schema"
                :values="plugin.settings"
                scope="instance"
                @saved="emit('changed', { ...plugin, settings: $event })"
            />
        </div>

        <div v-if="plugin.manifest.settings?.userSchema" class="border-t pt-3">
            <p class="pb-2 text-xs font-medium text-muted-foreground">For you</p>
            <PluginSettingsForm
                :plugin-id="plugin.id"
                :name="plugin.manifest.name"
                :schema="plugin.manifest.settings?.userSchema"
                :values="plugin.userSettings"
                scope="user"
                @saved="emit('changed', { ...plugin, userSettings: $event })"
            />
        </div>
    </div>
</template>
