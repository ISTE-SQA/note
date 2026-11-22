<script setup lang="ts">
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";

/**
 * The member-or-administrator choice, for an invitation and for an existing account. `label` names
 * it for a screen reader; what was picked is emitted as the select gives it, for the caller to check.
 */
defineProps<{ modelValue: string; label: string; triggerClass: string; disabled?: boolean }>();

const emit = defineEmits<{ "update:modelValue": [value: unknown] }>();
</script>

<template>
    <Select :model-value="modelValue" :disabled="disabled" @update:model-value="emit('update:modelValue', $event)">
        <SelectTrigger :aria-label="label" :class="triggerClass">
            <SelectValue placeholder="Role" />
        </SelectTrigger>
        <SelectContent>
            <SelectItem value="member">Member</SelectItem>
            <SelectItem value="admin">Administrator</SelectItem>
        </SelectContent>
    </Select>
</template>
