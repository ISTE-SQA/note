<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Label } from "@note/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import { bindings, formatKeys, shellOwnerId, type Keybinding } from "@/lib/keybindings";
import { colorMode } from "@/lib/theme";
import { containerIcon } from "@/components/sidebar/icons";
import { ensureFavouritesLoaded, favourites, moveFavourite, removeFavourite } from "@/state/favourites";
import { ChevronDown, ChevronUp, X } from "@lucide/vue";
import { onMounted } from "vue";

/**
 * General settings. Theme and the keyboard shortcuts, which is everything §6.4 promises here that
 * exists yet.
 *
 * The theme is `lib/theme.ts`'s single preference — the same one the rail's toggle flips and the same
 * class the plugin runtime hands out. Two of them, no "match the system": see the note there.
 *
 * Favourites are here as well as in the sidebar, because this is where somebody looks for a list they
 * want to *reorder* or prune — the sidebar is where one is added, from the row it is about.
 */
onMounted(ensureFavouritesLoaded);

/** The select hands back reka's `AcceptableValue`; only the two modes offered are accepted. */
function setMode(value: unknown): void {
    if (value === "light" || value === "dark") {
        colorMode.value = value;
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
            <Select :model-value="colorMode" @update:model-value="setMode($event)">
                <SelectTrigger id="settings-theme" class="w-56">
                    <SelectValue placeholder="Theme" />
                </SelectTrigger>
                <SelectContent>
                    <SelectItem value="light">Light</SelectItem>
                    <SelectItem value="dark">Dark</SelectItem>
                </SelectContent>
            </Select>
            <p class="text-xs text-muted-foreground">
                Applies immediately and is remembered in this browser — the rail's toggle is the same setting. A first
                visit takes the system's answer and then keeps it. Plugins see the resolved theme, so their views follow
                it too.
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

        <section class="flex flex-col gap-2">
            <Label>Sidebar favourites</Label>
            <ul
                v-if="favourites.length > 0"
                class="flex flex-col divide-y rounded-md border"
                data-testid="favourite-settings"
            >
                <li
                    v-for="(container, index) in favourites"
                    :key="container.id"
                    class="flex items-center gap-2 px-3 py-2 text-sm"
                >
                    <component :is="containerIcon(container)" class="size-4 shrink-0 text-muted-foreground" />
                    <span class="truncate">{{ container.title }}</span>
                    <div class="ml-auto flex shrink-0 items-center gap-1">
                        <Button
                            size="icon"
                            variant="ghost"
                            class="size-7"
                            aria-label="Move up"
                            :disabled="index === 0"
                            @click="moveFavourite(container.id, -1)"
                        >
                            <ChevronUp class="size-4" />
                        </Button>
                        <Button
                            size="icon"
                            variant="ghost"
                            class="size-7"
                            aria-label="Move down"
                            :disabled="index === favourites.length - 1"
                            @click="moveFavourite(container.id, 1)"
                        >
                            <ChevronDown class="size-4" />
                        </Button>
                        <Button
                            size="icon"
                            variant="ghost"
                            class="size-7"
                            aria-label="Remove from favourites"
                            @click="removeFavourite(container.id)"
                        >
                            <X class="size-4" />
                        </Button>
                    </div>
                </li>
            </ul>
            <p v-else class="rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground">
                Nothing pinned yet. Right-click a row in the sidebar and choose “Add to favourites”.
            </p>
            <p class="text-xs text-muted-foreground">
                Shown above the tree, on every machine you sign in from. A favourite is a shortcut, not a second place
                the container lives — removing one changes nothing about it.
            </p>
        </section>

        <!--
            Not a stub with a milestone on it any more, because the milestone was never the reason.
            There is no i18n in this client at all: every string in the shell and in thirteen plugins
            is written where it is used. A language *setting* on top of that would be a control that
            changes nothing, which is worse than not having one.
        -->
        <section class="flex flex-col gap-1">
            <Label>Language</Label>
            <p class="text-sm text-muted-foreground">
                English only. Nothing in the shell or its plugins is translated yet, so a language setting would have
                nothing to choose between.
            </p>
        </section>
    </div>
</template>
