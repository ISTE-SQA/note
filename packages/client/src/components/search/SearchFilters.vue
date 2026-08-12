<script setup lang="ts">
import { ensureIcons, resolveIcon } from "@/components/sidebar/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { containersById, ensureContainer } from "@/state/containers";
import { requestContainer } from "@/state/picker";
import { containerTypes, ensureContainerTypes } from "@/state/search";
import { FolderTree, X } from "@lucide/vue";
import { computed, onMounted, ref, watch } from "vue";

/**
 * The filters the palette has no room for (Note.md §3.6): container type, a subtree, a date range.
 *
 * They are `defineModel` bindings rather than one mutated object because the controller owns the
 * filter state and a component that writes into its parent's reactive prop makes it impossible to see,
 * from the parent, what changed.
 */
const types = defineModel<string[]>("types", { required: true });
const containerId = defineModel<string | undefined>("containerId");
const from = defineModel<string | undefined>("from");
const to = defineModel<string | undefined>("to");

const subtreeTitle = ref<string>();

onMounted(() => {
    ensureIcons();
    void ensureContainerTypes();
});

const available = computed(() =>
    [...containerTypes.value].sort((left, right) => left.label.localeCompare(right.label))
);

const active = computed(() => new Set(types.value));

watch(
    containerId,
    (id) => {
        subtreeTitle.value = id ? (containersById.get(id)?.title ?? "…") : undefined;
        if (!id) {
            return;
        }
        // The subtree may arrive from a shared URL, in which case nothing has ever loaded it. A failure
        // is left to the search itself, which answers the same question authoritatively.
        void ensureContainer(id)
            .then((container) => {
                if (containerId.value === id) {
                    subtreeTitle.value = container.title || "Untitled";
                }
            })
            .catch(() => {
                subtreeTitle.value = "Unknown container";
            });
    },
    { immediate: true }
);

function toggleType(type: string): void {
    types.value = active.value.has(type) ? types.value.filter((entry) => entry !== type) : [...types.value, type];
}

async function chooseSubtree(): Promise<void> {
    const chosen = await requestContainer({ title: "Search inside which container?" });
    if (chosen) {
        containerId.value = chosen;
    }
}

const anyActive = computed(
    () =>
        types.value.length > 0 || containerId.value !== undefined || from.value !== undefined || to.value !== undefined
);

function clearAll(): void {
    types.value = [];
    containerId.value = undefined;
    from.value = undefined;
    to.value = undefined;
}
</script>

<template>
    <div class="flex flex-col gap-3 rounded-lg border p-3" data-testid="search-filters">
        <div v-if="available.length > 0" class="flex flex-wrap items-center gap-1.5">
            <span class="mr-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">Type</span>
            <button
                v-for="descriptor in available"
                :key="descriptor.type"
                type="button"
                :aria-pressed="active.has(descriptor.type)"
                :data-testid="`search-type-${descriptor.type}`"
                :class="
                    cn(
                        'flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs',
                        'hover:bg-accent hover:text-accent-foreground',
                        active.has(descriptor.type) && 'border-primary bg-primary/10 text-foreground'
                    )
                "
                @click="toggleType(descriptor.type)"
            >
                <component :is="resolveIcon(descriptor.icon)" class="size-3.5" />
                {{ descriptor.label }}
            </button>
        </div>

        <div class="flex flex-wrap items-end gap-3">
            <div class="flex flex-col gap-1">
                <Label class="text-xs text-muted-foreground" for="search-from">Changed after</Label>
                <Input
                    id="search-from"
                    :model-value="from ?? ''"
                    type="date"
                    class="h-8 w-40"
                    data-testid="search-from"
                    @update:model-value="from = String($event) || undefined"
                />
            </div>
            <div class="flex flex-col gap-1">
                <Label class="text-xs text-muted-foreground" for="search-to">Changed before</Label>
                <Input
                    id="search-to"
                    :model-value="to ?? ''"
                    type="date"
                    class="h-8 w-40"
                    data-testid="search-to"
                    @update:model-value="to = String($event) || undefined"
                />
            </div>

            <div class="flex flex-col gap-1">
                <span class="text-xs text-muted-foreground">Inside</span>
                <div class="flex items-center gap-1">
                    <Button variant="outline" size="sm" class="h-8" data-testid="search-subtree" @click="chooseSubtree">
                        <FolderTree class="size-3.5" />
                        {{ subtreeTitle ?? "Everywhere" }}
                    </Button>
                    <Button
                        v-if="containerId"
                        variant="ghost"
                        size="icon"
                        class="size-8"
                        aria-label="Search everywhere again"
                        @click="containerId = undefined"
                    >
                        <X class="size-3.5" />
                    </Button>
                </div>
            </div>

            <Button v-if="anyActive" variant="ghost" size="sm" class="ml-auto h-8" @click="clearAll">
                Clear filters
            </Button>
        </div>
    </div>
</template>
