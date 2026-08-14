<script setup lang="ts">
import PluginRow from "@/components/settings/PluginRow.vue";
import PluginSettingsForm from "@/components/settings/PluginSettingsForm.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
import { api, currentUser } from "@/state/auth";
import type { Plugin, PluginRuntime } from "@note/protocol";
import { ShieldAlert } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { toast } from "vue-sonner";

/**
 * The plugin registry, as an administrator sees it (§6.4, PLAN Milestone 2.8).
 *
 * Listing plugins is admin-only server-side — whether a plugin is installed is administrative
 * information, and the asset proxy 404s identically for a disabled and an unknown one. A member
 * therefore gets a plain statement of that rather than a failed request dressed up as an error: they
 * are not broken, they are not an administrator.
 */
const isAdmin = computed(() => currentUser.value?.role === "admin");

const plugins = ref<Plugin[]>([]);
const loading = ref(false);
const error = ref<string | undefined>(undefined);

const url = ref("");
const installing = ref(false);

/**
 * What a member sees: the installed plugins that declare something *they* may decide. Read from the
 * runtime listing, which every signed-in user may read — the full plugin row is an admin's.
 */
const runtimes = ref<PluginRuntime[]>([]);
const mine = computed(() => runtimes.value.filter((entry) => entry.userSchema !== undefined));

let unsubscribe: (() => void) | undefined;

onMounted(() => {
    if (!isAdmin.value) {
        // A member reads the runtime listing, which is theirs to read; the full row is an admin's.
        void api.listPluginRuntimes().then((listing) => {
            runtimes.value = listing;
        });
        return;
    }
    void load();
    // Another administrator — or this shell's own refresh of a plugin — changes the registry; the
    // list is worth keeping honest while the dialog is open, and the frame is already arriving.
    unsubscribe = connection.on((message) => {
        if (message.channel === "system" && message.type === "pluginChanged") {
            void load();
        }
    });
});

onBeforeUnmount(() => {
    unsubscribe?.();
});

async function load(): Promise<void> {
    loading.value = true;
    try {
        plugins.value = await api.listPlugins();
        error.value = undefined;
    } catch (caught) {
        logger.warn("could not list plugins", caught);
        error.value = caught instanceof Error ? caught.message : String(caught);
    } finally {
        loading.value = false;
    }
}

async function install(): Promise<void> {
    const target = url.value.trim();
    if (!target) {
        return;
    }
    installing.value = true;
    try {
        const installed = await api.installPlugin({ url: target, enabled: true });
        url.value = "";
        replace(installed);
        toast.success(`${installed.manifest.name} installed`);
    } catch (caught) {
        logger.warn("could not install a plugin", caught);
        toast.error("Could not install that plugin", {
            description: caught instanceof Error ? caught.message : String(caught)
        });
    } finally {
        installing.value = false;
    }
}

function replace(plugin: Plugin): void {
    const known = plugins.value.some((entry) => entry.id === plugin.id);
    plugins.value = known
        ? plugins.value.map((entry) => (entry.id === plugin.id ? plugin : entry))
        : [...plugins.value, plugin];
}

function remove(id: string): void {
    plugins.value = plugins.value.filter((entry) => entry.id !== id);
}
</script>

<template>
    <div v-if="!isAdmin" class="flex flex-col gap-4">
        <p class="flex items-start gap-2 text-sm text-muted-foreground">
            <ShieldAlert class="mt-0.5 size-4 shrink-0" />
            <span>
                Which plugins are installed is up to an administrator. Anything below is yours, and applies to your
                account alone.
            </span>
        </p>

        <!-- Only the plugins that declare something a person may decide for themselves. A list of
             every installed plugin, most of them saying "nothing to configure", is a longer way of
             saying the sentence above. -->
        <section v-for="entry in mine" :key="entry.id" class="flex flex-col gap-2">
            <p class="text-sm font-medium">{{ entry.name }}</p>
            <PluginSettingsForm
                :plugin-id="entry.id"
                :name="entry.name"
                :schema="entry.userSchema"
                :values="entry.userSettings"
                scope="user"
                @saved="entry.userSettings = $event"
            />
        </section>

        <p v-if="mine.length === 0" class="text-sm text-muted-foreground">
            None of the installed plugins has anything for you to decide.
        </p>
    </div>

    <div v-else class="flex flex-col gap-6">
        <section class="flex flex-col gap-2">
            <Label for="plugin-install-url">Install by URL</Label>
            <div class="flex gap-2">
                <Input
                    id="plugin-install-url"
                    v-model="url"
                    class="max-w-md"
                    placeholder="https://plugins.example.org/hylimo"
                    :disabled="installing"
                    @keydown.enter.prevent="install"
                />
                <Button size="sm" :disabled="installing || url.trim() === ''" @click="install">Install</Button>
            </div>
            <p class="text-xs text-muted-foreground">
                The platform fetches <code>&lt;url&gt;/plugin.json</code>, validates it, and serves the plugin's assets
                from this origin from then on.
            </p>
        </section>

        <section class="flex flex-col gap-3">
            <p v-if="error" class="text-sm text-destructive">{{ error }}</p>

            <template v-if="loading && plugins.length === 0">
                <Skeleton class="h-24 w-full" />
                <Skeleton class="h-24 w-full" />
            </template>

            <p v-else-if="plugins.length === 0" class="text-sm text-muted-foreground">No plugins are installed yet.</p>

            <PluginRow
                v-for="plugin in plugins"
                :key="plugin.id"
                :plugin="plugin"
                @changed="replace"
                @removed="remove"
            />
        </section>
    </div>
</template>
