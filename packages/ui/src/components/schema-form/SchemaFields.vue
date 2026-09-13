<script setup lang="ts">
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { NumberInput } from "@note/ui/number-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import { Switch } from "@note/ui/switch";
import { Textarea } from "@note/ui/textarea";
import ChildrenField from "./ChildrenField.vue";
import ContainerField from "./ContainerField.vue";
import type { ContainerPicking } from "./picking.js";
import {
    parseSettingsSchema,
    toDraft,
    toSettings,
    visibleFields,
    type FormDraft,
    type SaveResult,
    type SchemaForm
} from "./schema.js";
import type { JsonSchema } from "@note/protocol";
import { TriangleAlert } from "@lucide/vue";
import { computed, ref, watch } from "vue";

/**
 * A JSON Schema, drawn — and nothing else.
 *
 * The generator in `lib/json-schema-form.ts` decides what *can* be rendered; this draws the result.
 * It reads nothing and writes nothing: every caller keeps its own idea of what saving means. There
 * are three, and they disagree about that completely —
 *
 *  - a **workflow node's** properties panel has no save button at all, because a node's
 *    configuration is written into a CRDT as it is typed (`change`);
 *  - a **plugin's settings** section has a save button and a PATCH behind it (`validate()`);
 *  - the **configure dialog** has a save button, and its form contains credentials.
 *
 * So both doors are open. `change` fires on every keystroke with the whole merged object, and a
 * caller that would rather ask once, on submit, calls {@link validate} through a template ref and
 * gets the same object plus the errors — which this component then draws under the fields they
 * belong to, since it is the only thing that knows where they are.
 *
 * **Secrets** (ADR 0010) are declared here rather than left to the caller because three separate
 * behaviours hang off one property name and they have to agree: the field is a password box, a
 * *stored* secret makes it optional and captions it `Unchanged` — the answer is on the server, where
 * the browser cannot see it — and a blank one is sent as `""`, which the server reads as "keep what
 * you have". Splitting those across two components is how one of them comes to be forgotten.
 */

const props = withDefaults(
    defineProps<{
        /** Namespaces the generated element ids, so two of these on one screen do not collide. */
        idPrefix: string;
        schema: JsonSchema | undefined;
        values: Record<string, unknown>;
        /** Properties whose value is a credential: drawn as password boxes. */
        secrets?: readonly string[];
        /** Those of them the server already holds. Their boxes start blank and stop being required. */
        storedSecrets?: readonly string[];
        /** Extra classes for the controls — a wide settings page does not want full-width boxes. */
        controlClass?: string;
        /** How an `x-note-container` field reaches the tree. Required only if the schema has one. */
        picking?: ContainerPicking;
    }>(),
    { secrets: () => [], storedSecrets: () => [], controlClass: "", picking: undefined }
);
const emit = defineEmits<{ change: [Record<string, unknown>] }>();

const secretNames = computed(() => new Set(props.secrets));
const storedNames = computed(() => new Set(props.storedSecrets));

/**
 * The form, with any already-stored secret demoted to optional.
 *
 * The generator's rule — a required field may not be blank — is right everywhere else and wrong for
 * a credential that is already in the database: the field *is* filled in, elsewhere.
 */
const form = computed<SchemaForm>(() => {
    const parsed = parseSettingsSchema(props.schema);
    if (storedNames.value.size === 0) {
        return parsed;
    }
    return {
        ...parsed,
        fields: parsed.fields.map((field) =>
            field.required && storedNames.value.has(field.name) ? { ...field, required: false } : field
        )
    };
});

const draft = ref<FormDraft>(start());
const errors = ref<Record<string, string>>({});
const shown = computed(() => visibleFields(form.value, draft.value));

/** The stored values as a draft, with every secret blank: they are never sent to a browser. */
function start(): FormDraft {
    const next = toDraft(form.value, props.values);
    for (const name of secretNames.value) {
        next[name] = "";
    }
    return next;
}

watch(
    () => [props.schema, props.values] as const,
    () => {
        draft.value = start();
        errors.value = {};
    },
    { deep: true }
);

/**
 * Merges the draft back over the stored values.
 *
 * `toSettings` is what preserves the fields the form could not draw, so a narrower result would let
 * a panel destroy configuration it never showed.
 */
function merge(): SaveResult {
    const result = toSettings(form.value, draft.value, props.values);
    if (!result.values || secretNames.value.size === 0) {
        return result;
    }
    // A blank secret reaches the server as an empty string rather than as an absent key: absent means
    // "no opinion" for an ordinary field, and the server reads "" as "keep what you have".
    for (const name of secretNames.value) {
        if (!result.values[name]) {
            result.values[name] = "";
        }
    }
    return result;
}

function commit(): void {
    const result = merge();
    // A field that does not validate yet — a number half-typed — leaves `values` undefined. Emitting
    // nothing is right: the draft keeps what was typed, and the last good configuration stays
    // written, so a keystroke in the middle of "12" cannot blank the value in the document.
    if (result.values) {
        emit("change", result.values);
    }
}

/**
 * What a caller with a save button asks on submit: the whole object, or `undefined` and the errors
 * drawn under the fields that caused them.
 */
function validate(): Record<string, unknown> | undefined {
    const result = merge();
    errors.value = result.errors;
    return result.values;
}

/** Throws the draft away and starts again from what is stored. The Reset button. */
function reset(): void {
    draft.value = start();
    errors.value = {};
}

defineExpose({ validate, reset });

const text = (name: string): string => String(draft.value[name] ?? "");
const flag = (name: string): boolean => draft.value[name] === true;
const isSecret = (name: string): boolean => secretNames.value.has(name);

/**
 * The draft holds text and `NumberInput` speaks numbers, so the two meet here.
 *
 * An empty box is `undefined` in both directions, which is what carries "All" across: `toSettings`
 * turns it into the `null` the setting is stored as, and only for a field that declared itself
 * unlimited.
 */
const count = (name: string): number | undefined => {
    const raw = text(name);
    return raw === "" || !Number.isFinite(Number(raw)) ? undefined : Number(raw);
};

function setCount(name: string, value: number | undefined): void {
    draft.value[name] = value === undefined ? "" : String(value);
    delete errors.value[name];
    commit();
}

function setText(name: string, value: unknown): void {
    draft.value[name] = String(value ?? "");
    // The complaint goes away as soon as the thing complained about is being dealt with.
    delete errors.value[name];
    commit();
}

/** An `x-note-children` field's list, which the draft carries as JSON text (see `toDraft`). */
const list = (name: string): string[] => {
    try {
        const parsed: unknown = JSON.parse(text(name) || "[]");
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    } catch {
        return [];
    }
};

function setList(name: string, value: string[]): void {
    draft.value[name] = JSON.stringify(value);
    delete errors.value[name];
    commit();
}

function setFlag(name: string, value: boolean): void {
    draft.value[name] = value;
    delete errors.value[name];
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
                    <!-- The switch renders as a `button`, whose accessible name a sibling `label`
                         only sometimes supplies; the `aria-label` makes it unambiguous. -->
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

                <!-- Without `picking` there is no tree to reach, so the field says so rather than
                     drawing a button that opens nothing. -->
                <ChildrenField
                    v-if="field.kind === 'children'"
                    :id="`${idPrefix}-${field.name}`"
                    :value="list(field.name)"
                    :container-type="field.containerType ?? ''"
                    :value-key="field.valueKey ?? ''"
                    :picking="picking"
                    @update:value="setList(field.name, $event)"
                />
                <ContainerField
                    v-else-if="field.kind === 'container' && picking"
                    :id="`${idPrefix}-${field.name}`"
                    :value="text(field.name)"
                    :container-type="field.containerType ?? ''"
                    :label="field.label"
                    :picking="picking"
                    :class="controlClass"
                    @update:value="setText(field.name, $event)"
                />
                <p v-else-if="field.kind === 'container'" class="text-muted-foreground text-xs">
                    This field names a container, and this form was not given a way to choose one.
                </p>

                <Select
                    v-else-if="field.kind === 'enum'"
                    :model-value="text(field.name)"
                    @update:model-value="setText(field.name, $event)"
                >
                    <SelectTrigger :id="`${idPrefix}-${field.name}`" class="w-full" :class="controlClass">
                        <SelectValue :placeholder="field.label" />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem v-for="option in field.options" :key="option.key" :value="option.key">
                            {{ option.label }}
                        </SelectItem>
                    </SelectContent>
                </Select>

                <Textarea
                    v-else-if="
                        field.kind === 'string' && !isSecret(field.name) && (field.description ?? '').length > 80
                    "
                    :id="`${idPrefix}-${field.name}`"
                    rows="3"
                    :model-value="text(field.name)"
                    :class="controlClass"
                    @update:model-value="setText(field.name, $event)"
                />

                <NumberInput
                    v-else-if="(field.kind === 'number' || field.kind === 'integer') && !isSecret(field.name)"
                    :id="`${idPrefix}-${field.name}`"
                    :model-value="count(field.name)"
                    :min="field.min"
                    :max="field.max"
                    :step="field.step"
                    :allow-all="field.unlimited"
                    :fallback="typeof field.default === 'number' ? field.default : undefined"
                    :class="controlClass"
                    @update:model-value="setCount(field.name, $event)"
                />

                <Input
                    v-else
                    :id="`${idPrefix}-${field.name}`"
                    :type="isSecret(field.name) ? 'password' : 'text'"
                    :placeholder="isSecret(field.name) && storedNames.has(field.name) ? 'Unchanged' : ''"
                    :autocomplete="isSecret(field.name) ? 'new-password' : 'off'"
                    :model-value="text(field.name)"
                    :class="controlClass"
                    @update:model-value="setText(field.name, $event)"
                />

                <p v-if="field.description" class="text-muted-foreground text-xs">{{ field.description }}</p>
                <p v-else-if="isSecret(field.name)" class="text-muted-foreground text-xs">
                    Stored encrypted. It is never sent back to a browser, including this one.
                </p>
                <p v-if="errors[field.name]" class="text-destructive text-xs">{{ errors[field.name] }}</p>
            </template>
        </div>
    </div>
</template>
