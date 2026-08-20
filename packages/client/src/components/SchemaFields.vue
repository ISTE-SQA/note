<script setup lang="ts">
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import { Switch } from "@note/ui/switch";
import { Textarea } from "@note/ui/textarea";
import ContainerField from "@/components/ContainerField.vue";
import { parseSettingsSchema, toDraft, toSettings, visibleFields, type FormDraft } from "@/lib/json-schema-form";
import type { JsonSchema } from "@note/protocol";
import { TriangleAlert } from "@lucide/vue";
import { computed, ref, watch } from "vue";

/**
 * A JSON Schema, drawn — and nothing else.
 *
 * The generator in `lib/json-schema-form.ts` decides what *can* be rendered; this draws the result
 * and emits the values back. It reads nothing and writes nothing, which is the difference between it
 * and `settings/PluginSettingsForm.vue`: that one owns a save button and an API call, and a workflow
 * node's properties panel has neither — a node's configuration is written into a CRDT as it is typed.
 *
 * It is here rather than beside its first caller because a generated form is now wanted in three
 * places (a plugin's settings, a container's configuration dialog, a workflow node) and the repo's
 * rule is that shared code moves the moment it is needed twice. The two older callers still have
 * their own copies of the markup; adopting this is noted in `docs/STATUS.md`.
 */

const props = defineProps<{
    /** Namespaces the generated element ids, so two of these on one screen do not collide. */
    idPrefix: string;
    schema: JsonSchema | undefined;
    values: Record<string, unknown>;
}>();
const emit = defineEmits<{ change: [Record<string, unknown>] }>();

const form = computed(() => parseSettingsSchema(props.schema));
const draft = ref<FormDraft>(toDraft(form.value, props.values));
const shown = computed(() => visibleFields(form.value, draft.value));

watch(
    () => [props.schema, props.values] as const,
    () => {
        draft.value = toDraft(form.value, props.values);
    },
    { deep: true }
);

/**
 * Emits the whole configuration object, not the one field that changed.
 *
 * `toSettings` is what merges the draft back over the stored values, and it is also what preserves
 * the fields the form could not draw — so emitting anything narrower would let the panel destroy
 * configuration it never showed.
 */
function commit(): void {
    const result = toSettings(form.value, draft.value, props.values);
    // A field that does not validate yet — a number half-typed — leaves `values` undefined. Emitting
    // nothing is right: the draft keeps what was typed, and the last good configuration stays
    // written, so a keystroke in the middle of "12" cannot blank the value in the document.
    if (result.values) {
        emit("change", result.values);
    }
}

const text = (name: string): string => String(draft.value[name] ?? "");
const flag = (name: string): boolean => draft.value[name] === true;

function setText(name: string, value: unknown): void {
    draft.value[name] = String(value ?? "");
    commit();
}

function setFlag(name: string, value: boolean): void {
    draft.value[name] = value;
    commit();
}
</script>

<template>
    <div class="flex flex-col gap-3">
        <p v-if="form.unsupportedRoot" class="text-muted-foreground text-xs">
            This schema declares {{ form.unsupportedRoot }} at the top level, which cannot be drawn as a form. The
            stored values are left untouched.
        </p>

        <div v-for="field in shown" :key="field.name" class="flex flex-col gap-1.5">
            <template v-if="field.kind === 'unsupported'">
                <div class="flex items-start gap-2 rounded-md border border-dashed px-3 py-2">
                    <TriangleAlert class="text-muted-foreground mt-0.5 size-3.5 shrink-0" />
                    <div class="text-muted-foreground text-xs">
                        <span class="text-foreground font-medium">{{ field.label }}</span>
                        — unsupported field type ({{ field.detail }}). Left exactly as it was stored.
                    </div>
                </div>
            </template>

            <template v-else-if="field.kind === 'boolean'">
                <div class="flex items-center gap-3">
                    <Switch
                        :id="`${idPrefix}-${field.name}`"
                        :model-value="flag(field.name)"
                        :aria-label="field.label"
                        @update:model-value="setFlag(field.name, $event)"
                    />
                    <Label :for="`${idPrefix}-${field.name}`">{{ field.label }}</Label>
                </div>
                <p v-if="field.description" class="text-muted-foreground text-xs">{{ field.description }}</p>
            </template>

            <template v-else>
                <Label :for="`${idPrefix}-${field.name}`" class="text-xs">
                    {{ field.label }}
                    <span v-if="field.required" class="text-destructive">*</span>
                </Label>

                <ContainerField
                    v-if="field.kind === 'container'"
                    :id="`${idPrefix}-${field.name}`"
                    :value="text(field.name)"
                    :container-type="field.containerType ?? ''"
                    :label="field.label"
                    @update:value="setText(field.name, $event)"
                />

                <Select
                    v-else-if="field.kind === 'enum'"
                    :model-value="text(field.name)"
                    @update:model-value="setText(field.name, $event)"
                >
                    <SelectTrigger :id="`${idPrefix}-${field.name}`" class="w-full">
                        <SelectValue :placeholder="field.label" />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem v-for="option in field.options" :key="option.key" :value="option.key">
                            {{ option.label }}
                        </SelectItem>
                    </SelectContent>
                </Select>

                <Textarea
                    v-else-if="field.kind === 'string' && (field.description ?? '').length > 80"
                    :id="`${idPrefix}-${field.name}`"
                    rows="3"
                    :model-value="text(field.name)"
                    @update:model-value="setText(field.name, $event)"
                />

                <Input
                    v-else
                    :id="`${idPrefix}-${field.name}`"
                    :type="field.kind === 'string' ? 'text' : 'number'"
                    :step="field.kind === 'integer' ? 1 : 'any'"
                    :model-value="text(field.name)"
                    @update:model-value="setText(field.name, $event)"
                />

                <p v-if="field.description" class="text-muted-foreground text-xs">{{ field.description }}</p>
            </template>
        </div>
    </div>
</template>
