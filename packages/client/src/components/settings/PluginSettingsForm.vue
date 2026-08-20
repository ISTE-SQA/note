<script setup lang="ts">
import { Button } from "@note/ui/button";
import { SchemaFields, parseSettingsSchema } from "@note/ui/schema-form";
import { shellPicking } from "@/state/picking";

import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import type { JsonSchema } from "@note/protocol";
import { computed, ref, useTemplateRef } from "vue";
import { toast } from "vue-sonner";

/**
 * One plugin's settings section, generated from a schema in its manifest (§2.3, §6.4).
 *
 * The fields themselves are `SchemaFields.vue` — the same component the configure dialog and a
 * workflow node's properties panel draw, because a generated form is one problem and the three
 * places that need one were three copies of it. What is left here is everything that is actually
 * about *plugin settings*: which endpoint the answers go to, and that they go there when a button is
 * pressed rather than as they are typed.
 *
 * Fields the generator could not understand are shown as such rather than hidden, and their stored
 * values survive a save — the PATCH replaces the whole settings object, so the merge happens in
 * `toSettings` and not here.
 *
 * **Two scopes, one form.** `instance` is the installation's answer, written by an admin and applied
 * to everybody; `user` is this person's own. They are separate schemas and separate rows, never a
 * default and an override, so the same component draws either — only where it reads and writes
 * changes.
 */
/**
 * Given the schema and the values rather than the whole plugin row, because the two callers do not
 * have the same thing in hand: the admin list has `Plugin`, and a member — who may not read that
 * listing at all — has only what the runtime hands the shell.
 */
const props = withDefaults(
    defineProps<{
        pluginId: string;
        name: string;
        schema: JsonSchema | undefined;
        values: Record<string, unknown>;
        scope?: "instance" | "user";
    }>(),
    { scope: "instance" }
);
const emit = defineEmits<{ saved: [Record<string, unknown>] }>();

const isUser = computed(() => props.scope === "user");
/** Only to decide what to say when there is nothing to draw, and whether to offer the buttons. */
const form = computed(() => parseSettingsSchema(props.schema));
const fields = useTemplateRef<InstanceType<typeof SchemaFields>>("fields");
const saving = ref(false);

async function save(): Promise<void> {
    const values = fields.value?.validate();
    if (!values) {
        return;
    }
    saving.value = true;
    try {
        const saved = isUser.value
            ? await api.updatePluginUserSettings(props.pluginId, values)
            : (await api.updatePlugin(props.pluginId, { settings: values })).settings;
        emit("saved", saved);
        toast.success(`${props.name} settings saved`);
    } catch (error) {
        logger.warn(`could not save settings for ${props.pluginId}`, error);
        toast.error("Could not save the settings", {
            description: error instanceof Error ? error.message : String(error)
        });
    } finally {
        saving.value = false;
    }
}
</script>

<template>
    <form class="flex flex-col gap-4" data-slot="plugin-settings" @submit.prevent="save">
        <p v-if="!form.unsupportedRoot && form.fields.length === 0" class="text-muted-foreground text-xs">
            This plugin declares no settings.
        </p>

        <SchemaFields
            ref="fields"
            :picking="shellPicking"
            :id-prefix="`setting-${scope}-${pluginId}`"
            :schema="schema"
            :values="values"
            control-class="max-w-sm"
        />

        <div v-if="form.fields.some((field) => field.kind !== 'unsupported')" class="flex gap-2">
            <Button type="submit" size="sm" :disabled="saving">Save settings</Button>
            <Button type="button" size="sm" variant="ghost" :disabled="saving" @click="fields?.reset()">Reset</Button>
        </div>
    </form>
</template>
