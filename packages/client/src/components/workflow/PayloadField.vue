<script setup lang="ts">
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { Switch } from "@note/ui/switch";
import { Textarea } from "@note/ui/textarea";
import type { WorkflowPort } from "@note/protocol";
import { computed } from "vue";
import { ContainerField } from "@note/ui/schema-form";
import { shellPicking } from "@/state/picking";

/**
 * One value of a pretended payload, drawn from the port it will arrive on.
 *
 * Its own component only because `SimulateTriggerDialog` draws the same field twice — once for the
 * ports the graph reads and once for the ones behind the fold — and a control this fiddly copied into
 * two places is a control that will be fixed in one of them.
 */

const props = defineProps<{ port: WorkflowPort; value: unknown }>();
const emit = defineEmits<{ update: [value: unknown] }>();

/** Text is the fallback; a body is the one thing worth more than a line of. */
const kind = computed<"container" | "boolean" | "number" | "long" | "text">(() => {
    if (props.port.type === "container") {
        return "container";
    }
    if (props.port.type === "boolean") {
        return "boolean";
    }
    if (props.port.type === "number") {
        return "number";
    }
    return props.port.id === "text" || props.port.id === "body" ? "long" : "text";
});

const id = computed(() => `workflow-simulate-${props.port.id}`);
const text = computed(() => String(props.value ?? ""));
</script>

<template>
    <div class="flex flex-col gap-1.5">
        <Label :for="id">{{ port.label }}</Label>

        <ContainerField
            v-if="kind === 'container'"
            :id="id"
            :picking="shellPicking"
            :value="text"
            container-type=""
            :label="port.label"
            @update:value="emit('update', $event)"
        />
        <Switch
            v-else-if="kind === 'boolean'"
            :id="id"
            :model-value="value === true"
            @update:model-value="emit('update', $event === true ? true : undefined)"
        />
        <Textarea
            v-else-if="kind === 'long'"
            :id="id"
            rows="4"
            :data-testid="id"
            :model-value="text"
            @update:model-value="emit('update', String($event ?? ''))"
        />
        <Input
            v-else
            :id="id"
            :type="kind === 'number' ? 'number' : 'text'"
            :data-testid="id"
            :model-value="text"
            @update:model-value="emit('update', kind === 'number' ? Number($event) || undefined : String($event ?? ''))"
        />

        <p v-if="port.description" class="text-muted-foreground text-xs">{{ port.description }}</p>
    </div>
</template>
