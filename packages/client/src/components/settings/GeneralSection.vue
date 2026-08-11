<script setup lang="ts">
import ComingLater from "@/components/settings/ComingLater.vue";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useColorMode } from "@vueuse/core";

/**
 * General settings. Theme, and honestly nothing else yet.
 *
 * `useColorMode` with the shell's storage key is the same source the header toggle writes, which is
 * the same class `lib/theme.ts` observes and hands to plugins — one preference, three readers, no
 * copy of it here.
 */
const mode = useColorMode({ storageKey: "note.theme" });

/** The select hands back reka's `AcceptableValue`; only the three modes offered are accepted. */
function setMode(value: unknown): void {
    if (value === "light" || value === "dark" || value === "auto") {
        mode.value = value;
    }
}
</script>

<template>
    <div class="flex flex-col gap-6">
        <section class="flex flex-col gap-2">
            <Label for="settings-theme">Theme</Label>
            <Select :model-value="mode" @update:model-value="setMode($event)">
                <SelectTrigger id="settings-theme" class="w-56">
                    <SelectValue placeholder="Theme" />
                </SelectTrigger>
                <SelectContent>
                    <SelectItem value="light">Light</SelectItem>
                    <SelectItem value="dark">Dark</SelectItem>
                    <SelectItem value="auto">Match the system</SelectItem>
                </SelectContent>
            </Select>
            <p class="text-xs text-muted-foreground">
                Applies immediately and is remembered in this browser. Plugins see the resolved theme, so their views
                follow it too.
            </p>
        </section>

        <ComingLater :milestone="5">Language, sidebar favourites and keybindings</ComingLater>
    </div>
</template>
