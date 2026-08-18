<script setup lang="ts">
import ContainerField from "@/components/ContainerField.vue";
import { Button } from "@note/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import { Switch } from "@note/ui/switch";
import {
    parseSettingsSchema,
    toDraft,
    toSettings,
    visibleFields,
    type FormDraft,
    type SchemaForm
} from "@/lib/json-schema-form";
import { answerConfiguration, pendingConfigure } from "@/state/configure";
import { createConfigured, reconfigure } from "@/state/containers";
import { computed, nextTick, ref, useTemplateRef, watch } from "vue";

/**
 * The dialog behind `requiresConfiguration` (§2.3): a mail account, a chat server — anything that
 * cannot exist until somebody has said which one it is.
 *
 * The form is generated from the type's `configSchema` by the same code that generates a plugin's
 * settings section, because they are the same problem and one of them was already solved. What is new
 * here is **secrets** (ADR 0010): the properties the manifest names are drawn as password fields, and
 * they behave differently from every other field in one specific way — an empty one means "leave the
 * stored credential alone", not "clear it". That is what makes it possible to change the host of an
 * account without retyping its password, and it is why a stored secret does not count as a missing
 * required answer.
 *
 * The shell owns this rather than the plugin because the answers include credentials, and the platform
 * is the only thing that knows where a credential may go.
 */
const request = computed(() => pendingConfigure.value);
const descriptor = computed(() => request.value?.descriptor);

const open = computed({
    get: () => request.value !== undefined,
    set: (value: boolean) => {
        if (!value) {
            answerConfiguration(null);
        }
    }
});

const secretNames = computed(() => new Set(descriptor.value?.secrets ?? []));
/** Which credentials are already stored, so their fields can say so and be left blank. */
const storedSecrets = computed(() => new Set(request.value?.existing?.secretNames ?? []));

/**
 * The form, with any already-stored secret demoted to optional.
 *
 * The generator's rule — a required field may not be blank — is right everywhere else and wrong here:
 * the field *is* filled in, on the server, where the browser cannot see it.
 */
const form = computed<SchemaForm>(() => {
    const parsed = parseSettingsSchema(descriptor.value?.configSchema ?? undefined);
    return {
        ...parsed,
        fields: parsed.fields.map((field) =>
            field.required && storedSecrets.value.has(field.name) ? { ...field, required: false } : field
        )
    };
});

const title = ref("");
const draft = ref<FormDraft>({});
/**
 * The fields as they stand right now, which is not the same list as `form.fields`: a type may hide a
 * field behind another's value (`x-note-visible-when`), and an account that asks *how* to sign in
 * should show the boxes for the method that was picked and no others.
 */
const shown = computed(() => visibleFields(form.value, draft.value));
const errors = ref<Record<string, string>>({});
const saving = ref(false);
const failure = ref("");

const titleInput = useTemplateRef<InstanceType<typeof Input>>("titleInput");

watch(request, (value) => {
    errors.value = {};
    failure.value = "";
    if (!value) {
        return;
    }
    title.value = value.existing?.title ?? value.descriptor.label;
    draft.value = toDraft(form.value, value.existing?.config ?? {});
    // A stored secret is never sent to a browser, so its field starts blank whatever the draft says.
    for (const name of storedSecrets.value) {
        draft.value[name] = "";
    }
    void nextTick(() => titleInput.value?.$el?.focus?.());
});

function text(name: string): string {
    const value = draft.value[name];
    return typeof value === "string" ? value : "";
}

function isSecret(name: string): boolean {
    return secretNames.value.has(name);
}

async function submit(): Promise<void> {
    const target = request.value;
    if (!target || saving.value) {
        return;
    }
    const result = toSettings(form.value, draft.value, target.existing?.config ?? {});
    errors.value = result.errors;
    if (!result.values) {
        return;
    }
    // A blank secret field has to reach the server as an empty string rather than as an absent key:
    // absent means "no opinion" for an ordinary field, and the server reads "" as "keep what you
    // have". Both end in the same place, and being explicit costs nothing.
    for (const name of secretNames.value) {
        if (!result.values[name]) {
            result.values[name] = "";
        }
    }

    saving.value = true;
    failure.value = "";
    try {
        const name = title.value.trim() || target.descriptor.label;
        const saved = target.existing
            ? await reconfigure(target.existing.id, name, result.values)
            : target.parentId
              ? await createConfigured(target.parentId, target.descriptor.type, name, result.values)
              : undefined;
        if (saved) {
            answerConfiguration(saved.id);
        } else {
            // `createConfigured` has already told the user what went wrong; this only keeps the dialog
            // open, with their answers still in it, so the fix does not mean typing it all again.
            failure.value = "That did not save. The details are in the message above.";
        }
    } finally {
        saving.value = false;
    }
}
</script>

<template>
    <Dialog v-model:open="open">
        <DialogContent class="flex max-h-[80vh] flex-col gap-4 sm:max-w-lg" data-slot="configure-container">
            <DialogHeader>
                <DialogTitle>
                    {{ request?.existing ? `Configure ${request.existing.title}` : `New ${descriptor?.label}` }}
                </DialogTitle>
                <DialogDescription>
                    {{ form.description ?? `Tell ${descriptor?.label} which one this is.` }}
                </DialogDescription>
            </DialogHeader>

            <form class="flex flex-col gap-4 overflow-y-auto" @submit.prevent="submit">
                <div class="flex flex-col gap-1.5">
                    <Label for="configure-title">Name</Label>
                    <Input id="configure-title" ref="titleInput" v-model="title" autocomplete="off" />
                </div>

                <div v-for="field in shown" :key="field.name" class="flex flex-col gap-1.5">
                    <template v-if="field.kind === 'unsupported'">
                        <p class="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">
                            <span class="font-medium text-foreground">{{ field.label }}</span>
                            — this plugin asks for something the dialog cannot draw ({{ field.detail }}).
                        </p>
                    </template>

                    <template v-else-if="field.kind === 'boolean'">
                        <div class="flex items-center gap-3">
                            <Switch
                                :id="`configure-${field.name}`"
                                :model-value="draft[field.name] === true"
                                :aria-label="field.label"
                                @update:model-value="draft[field.name] = $event"
                            />
                            <Label :for="`configure-${field.name}`">{{ field.label }}</Label>
                        </div>
                        <p v-if="field.description" class="text-xs text-muted-foreground">{{ field.description }}</p>
                    </template>

                    <template v-else-if="field.kind === 'container'">
                        <Label :for="`configure-${field.name}`">
                            {{ field.label }}
                            <span v-if="field.required" class="text-destructive">*</span>
                        </Label>
                        <ContainerField
                            :id="`configure-${field.name}`"
                            :value="text(field.name)"
                            :container-type="field.containerType ?? ''"
                            :label="field.label"
                            @update:value="draft[field.name] = $event"
                        />
                        <p v-if="field.description" class="text-xs text-muted-foreground">{{ field.description }}</p>
                        <p v-if="errors[field.name]" class="text-xs text-destructive">{{ errors[field.name] }}</p>
                    </template>

                    <template v-else>
                        <Label :for="`configure-${field.name}`">
                            {{ field.label }}
                            <span v-if="field.required" class="text-destructive">*</span>
                        </Label>
                        <Select
                            v-if="field.kind === 'enum'"
                            :model-value="text(field.name)"
                            @update:model-value="draft[field.name] = String($event ?? '')"
                        >
                            <SelectTrigger :id="`configure-${field.name}`" class="w-full">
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
                            :id="`configure-${field.name}`"
                            :type="isSecret(field.name) ? 'password' : field.kind === 'string' ? 'text' : 'number'"
                            :placeholder="isSecret(field.name) && storedSecrets.has(field.name) ? 'Unchanged' : ''"
                            :autocomplete="isSecret(field.name) ? 'new-password' : 'off'"
                            :model-value="text(field.name)"
                            @update:model-value="draft[field.name] = String($event ?? '')"
                        />
                        <p v-if="field.description" class="text-xs text-muted-foreground">{{ field.description }}</p>
                        <p v-else-if="isSecret(field.name)" class="text-xs text-muted-foreground">
                            Stored encrypted. It is never sent back to a browser, including this one.
                        </p>
                        <p v-if="errors[field.name]" class="text-xs text-destructive">{{ errors[field.name] }}</p>
                    </template>
                </div>

                <p v-if="failure" class="text-xs text-destructive">{{ failure }}</p>

                <DialogFooter>
                    <Button type="button" variant="ghost" :disabled="saving" @click="answerConfiguration(null)">
                        Cancel
                    </Button>
                    <Button type="submit" :disabled="saving">
                        {{ request?.existing ? "Save" : "Add" }}
                    </Button>
                </DialogFooter>
            </form>
        </DialogContent>
    </Dialog>
</template>
