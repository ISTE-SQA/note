<script setup lang="ts">
import { SchemaFields, parseSettingsSchema, type ChildOption, type ContainerPicking } from "@note/ui/schema-form";
import { shellPicking } from "@/state/picking";
import { listChildrenPage } from "@/state/containers";
import { Button } from "@note/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";

import { answerConfiguration, pendingConfigure } from "@/state/configure";
import { createConfigured, reconfigure } from "@/state/containers";
import { computed, nextTick, ref, useTemplateRef, watch } from "vue";

/**
 * The dialog behind `requiresConfiguration` (§2.3): a mail account, a chat server — anything that
 * cannot exist until somebody has said which one it is.
 *
 * The form is `SchemaFields.vue`, the same component that draws a plugin's settings and a workflow
 * node's properties, because they are the same problem. **Secrets** (ADR 0010) live there too: the
 * properties this type names as credentials are drawn as password boxes, an empty one means "leave
 * the stored credential alone" rather than "clear it", and a stored one therefore does not count as
 * a missing required answer. That is what makes it possible to change an account's host without
 * retyping its password.
 *
 * What is left here is the part that is about *containers*: the name, which is not a schema field at
 * all, and which of `createConfigured`/`reconfigure` the answers are handed to.
 *
 * The shell owns this rather than the plugin because the answers include credentials, and the
 * platform is the only thing that knows where a credential may go.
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

/**
 * The shell's picking, plus a way to list **this** container's children for an `x-note-children`
 * field (ADR 0155) — which only exists when there is a container, so a create dialog gets none and the
 * field says why.
 */
const picking = computed<ContainerPicking>(() => {
    const existing = request.value?.existing;
    if (!existing) {
        return shellPicking;
    }
    return {
        ...shellPicking,
        children: async (containerType, valueKey) => {
            const options: ChildOption[] = [];
            let after: string | undefined;
            // Bounded: a checklist of a thousand rows is not a setting anybody can use.
            for (let page = 0; page < 10; page += 1) {
                const answer = await listChildrenPage(existing.id, { after, limit: 200 });
                for (const child of answer.items) {
                    const value = (child.config as Record<string, unknown> | null)?.[valueKey];
                    if (child.type === containerType && typeof value === "string") {
                        options.push({ value, label: child.title || value });
                    }
                }
                if (!answer.nextCursor) {
                    break;
                }
                after = answer.nextCursor;
            }
            return options;
        }
    };
});

const schema = computed(() => descriptor.value?.configSchema ?? undefined);
/** Only for the dialog's own description line; the fields are drawn by the child. */
const form = computed(() => parseSettingsSchema(schema.value));
const secrets = computed(() => descriptor.value?.secrets ?? []);
/** Which credentials are already stored, so their boxes can say so and be left blank. */
const storedSecrets = computed(() => request.value?.existing?.secretNames ?? []);
const stored = computed(() => request.value?.existing?.config ?? {});

const title = ref("");
const saving = ref(false);
const failure = ref("");

const fields = useTemplateRef<InstanceType<typeof SchemaFields>>("fields");
const titleInput = useTemplateRef<InstanceType<typeof Input>>("titleInput");

watch(request, (value) => {
    failure.value = "";
    if (!value) {
        return;
    }
    title.value = value.existing?.title ?? value.descriptor.label;
    // The fields reset themselves: `stored` changes with the request, and that is what they watch.
    void nextTick(() => titleInput.value?.$el?.focus?.());
});

async function submit(): Promise<void> {
    const target = request.value;
    if (!target || saving.value) {
        return;
    }
    const values = fields.value?.validate();
    if (!values) {
        return;
    }

    saving.value = true;
    failure.value = "";
    try {
        const name = title.value.trim() || target.descriptor.label;
        const saved = target.existing
            ? await reconfigure(target.existing.id, name, values)
            : target.parentId
              ? await createConfigured(target.parentId, target.descriptor.type, name, values)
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

            <!--
                The padding is the focus ring, which `@note/ui`'s controls paint *outside* their
                border box (3px). This form is the scroll container and every field is its full
                width, so without room the ring is cut off flat down both sides — which reads as the
                field being cropped rather than as a ring being clipped. The negative margin gives
                the box the room and puts the fields back under the title; `scroll-p-1` is for the
                same ring at the top and bottom, since focusing a control scrolls it flush to the
                edge. A pixel more than the ring because the dialog is centred by a translate and
                therefore lands on a fractional pixel: 3px of padding measured 2.9.
            -->
            <form class="-mx-1 flex flex-col gap-4 overflow-y-auto px-1 py-1 scroll-p-1" @submit.prevent="submit">
                <div class="flex flex-col gap-1.5">
                    <Label for="configure-title">Name</Label>
                    <Input id="configure-title" ref="titleInput" v-model="title" autocomplete="off" />
                </div>

                <SchemaFields
                    ref="fields"
                    :picking="picking"
                    id-prefix="configure"
                    :schema="schema"
                    :values="stored"
                    :secrets="secrets"
                    :stored-secrets="storedSecrets"
                />

                <p v-if="failure" class="text-destructive text-xs">{{ failure }}</p>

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
