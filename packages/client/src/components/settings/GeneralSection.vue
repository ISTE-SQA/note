<script setup lang="ts">
import ComingLater from "@/components/settings/ComingLater.vue";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { bindings, formatKeys, shellOwnerId, type Keybinding } from "@/lib/keybindings";
import { useColorMode } from "@vueuse/core";

/**
 * General settings. Theme and the keyboard shortcuts, which is everything §6.4 promises here that
 * exists yet.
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

/**
 * The shortcut list is the live registry, in the order the matcher considers it — the shell's own
 * bindings first, then each plugin's. So a reader who wonders which of two identical chords wins can
 * see the answer here: the one listed first.
 */
function ownerLabel(binding: Keybinding): string {
    return binding.ownerId === shellOwnerId ? "Shell" : binding.ownerId;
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

        <section class="flex flex-col gap-2">
            <Label>Keyboard shortcuts</Label>
            <ul v-if="bindings.length > 0" class="flex flex-col divide-y rounded-md border" data-testid="shortcut-list">
                <li v-for="binding in bindings" :key="binding.id" class="flex items-center gap-3 px-3 py-2 text-sm">
                    <span class="truncate">{{ binding.label }}</span>
                    <span class="ml-auto shrink-0 text-xs text-muted-foreground">{{ ownerLabel(binding) }}</span>
                    <kbd class="shrink-0 rounded border px-1.5 py-0.5 text-xs tracking-widest">
                        {{ formatKeys(binding.keys) }}
                    </kbd>
                </li>
            </ul>
            <p v-else class="rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground">
                Nothing has claimed a shortcut yet.
            </p>
            <p class="text-xs text-muted-foreground">
                Read-only: the shell takes these on the capture phase so a plugin's editor cannot swallow them, and
                changing one is not built yet.
            </p>
        </section>

        <ComingLater :milestone="5">Language and sidebar favourites</ComingLater>
    </div>
</template>
