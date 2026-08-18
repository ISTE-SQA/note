<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import { Switch } from "@note/ui/switch";
import { parseSettingsSchema, toDraft, toSettings, visibleFields, type FormDraft } from "@/lib/json-schema-form";
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import type { JsonSchema } from "@note/protocol";
import { TriangleAlert } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { toast } from "vue-sonner";

/**
 * One plugin's settings section, generated from a schema in its manifest (§2.3, §6.4).
 *
 * The generator in `lib/json-schema-form.ts` decides what can be rendered; this component only draws
 * the result. Fields it could not understand are shown as such rather than hidden, and their stored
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
const stored = computed(() => props.values);
const form = computed(() => parseSettingsSchema(props.schema));

const draft = ref<FormDraft>(toDraft(form.value, stored.value));
/** What is drawn right now: a field may be hidden behind another's value (`x-note-visible-when`). */
const shown = computed(() => visibleFields(form.value, draft.value));
const errors = ref<Record<string, string>>({});
const saving = ref(false);

// A registry refresh replaces the row object; the draft follows it rather than holding values that
// belong to a version of the plugin that is no longer installed.
watch(
    () => props.values,
    () => {
        draft.value = toDraft(form.value, stored.value);
        errors.value = {};
    }
);

function text(name: string): string {
    const value = draft.value[name];
    return typeof value === "string" ? value : "";
}

function setText(name: string, value: unknown): void {
    draft.value[name] = value === undefined || value === null ? "" : String(value);
}

function flag(name: string): boolean {
    return draft.value[name] === true;
}

async function save(): Promise<void> {
    const result = toSettings(form.value, draft.value, stored.value);
    errors.value = result.errors;
    if (!result.values) {
        return;
    }
    saving.value = true;
    try {
        const saved = isUser.value
            ? await api.updatePluginUserSettings(props.pluginId, result.values)
            : (await api.updatePlugin(props.pluginId, { settings: result.values })).settings;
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

function reset(): void {
    draft.value = toDraft(form.value, stored.value);
    errors.value = {};
}
</script>

<template>
    <form class="flex flex-col gap-4" data-slot="plugin-settings" @submit.prevent="save">
        <p v-if="form.unsupportedRoot" class="text-xs text-muted-foreground">
            This plugin's settings schema declares {{ form.unsupportedRoot }} at the top level, which the settings
            dialog cannot render. Its stored settings are left untouched.
        </p>

        <p v-else-if="form.fields.length === 0" class="text-xs text-muted-foreground">
            This plugin declares no settings.
        </p>

        <div v-for="field in shown" :key="field.name" class="flex flex-col gap-1.5">
            <template v-if="field.kind === 'unsupported'">
                <div class="flex items-start gap-2 rounded-md border border-dashed px-3 py-2">
                    <TriangleAlert class="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    <div class="text-xs text-muted-foreground">
                        <span class="font-medium text-foreground">{{ field.label }}</span>
                        — unsupported field type ({{ field.detail }}). It is left exactly as the plugin stored it.
                    </div>
                </div>
            </template>

            <template v-else-if="field.kind === 'boolean'">
                <div class="flex items-center gap-3">
                    <!-- The switch renders as a `button`, whose accessible name a sibling `label`
                         only sometimes supplies; the `aria-label` makes it unambiguous. -->
                    <Switch
                        :id="`setting-${scope}-${pluginId}-${field.name}`"
                        :model-value="flag(field.name)"
                        :aria-label="field.label"
                        @update:model-value="draft[field.name] = $event"
                    />
                    <Label :for="`setting-${scope}-${pluginId}-${field.name}`">{{ field.label }}</Label>
                </div>
                <p v-if="field.description" class="text-xs text-muted-foreground">{{ field.description }}</p>
            </template>

            <template v-else>
                <Label :for="`setting-${scope}-${pluginId}-${field.name}`">
                    {{ field.label }}
                    <span v-if="field.required" class="text-destructive">*</span>
                </Label>

                <Select
                    v-if="field.kind === 'enum'"
                    :model-value="text(field.name)"
                    @update:model-value="setText(field.name, $event)"
                >
                    <SelectTrigger :id="`setting-${scope}-${pluginId}-${field.name}`" class="w-64">
                        <SelectValue :placeholder="field.label" />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem v-for="option in field.options" :key="option.key" :value="option.key">
                            {{ option.label }}
                        </SelectItem>
                    </SelectContent>
                </Select>

                <Input
                    v-else
                    :id="`setting-${scope}-${pluginId}-${field.name}`"
                    class="max-w-sm"
                    :type="field.kind === 'string' ? 'text' : 'number'"
                    :step="field.kind === 'integer' ? 1 : 'any'"
                    :model-value="text(field.name)"
                    @update:model-value="setText(field.name, $event)"
                />

                <p v-if="field.description" class="text-xs text-muted-foreground">{{ field.description }}</p>
                <p v-if="errors[field.name]" class="text-xs text-destructive">{{ errors[field.name] }}</p>
            </template>
        </div>

        <div v-if="form.fields.some((field) => field.kind !== 'unsupported')" class="flex gap-2">
            <Button type="submit" size="sm" :disabled="saving">Save settings</Button>
            <Button type="button" size="sm" variant="ghost" :disabled="saving" @click="reset">Reset</Button>
        </div>
    </form>
</template>
