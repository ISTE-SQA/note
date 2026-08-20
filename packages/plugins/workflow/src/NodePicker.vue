<script setup lang="ts">
import { ScrollArea } from "@note/ui/scroll-area";
import { Input } from "@note/ui/input";
import type { WorkflowNodeTemplate } from "@note/protocol";
import { computed, ref, type Component } from "vue";

/**
 * What can be added to the canvas (Note.md §8.2, ADR 0037).
 *
 * The list is the server's, assembled per request from what is installed, and it is **the whole of
 * the workflow's vocabulary**: an operation that is not here cannot be put on a canvas. That is how
 * ADR 0035's "`never` operations are not offered" is enforced in the editor — not by a rule in this
 * component, but by the operation simply not being in what arrived.
 *
 * Grouped, because the flat list is a hundred rows once a few plugins are installed, and ordered with
 * **Triggers first**: a graph with no trigger cannot run, so the first thing somebody needs is the
 * first thing they see.
 *
 * **A row is one line, and the description is on hover.** It used to be two lines with the sentence
 * clamped underneath, which made a list of thirty steps four screens long and — because every row was
 * two-thirds explanation — made scanning for a name into reading. The sentence still matters when you
 * do not know what a step is; it does not matter at all when you are looking for the one you already
 * know. `data-tip` (ADR 0018) is the shell's own label, so it works the same here as everywhere else,
 * and `left` keeps it off the list it is describing.
 */

const props = defineProps<{
    templates: readonly WorkflowNodeTemplate[];
    /** `ctx.ui.icon`: the catalogue names its glyphs at runtime, so they are resolved by the shell. */
    icon: (name: string) => Component;
}>();
const emit = defineEmits<{ add: [template: WorkflowNodeTemplate] }>();

const query = ref("");

/** Triggers first, then the hand-written kinds, then everything a plugin contributed, alphabetically. */
const groupOrder = ["Triggers", "Steps", "Logic", "Text & numbers", "Containers"];

const groups = computed(() => {
    const needle = query.value.trim().toLowerCase();
    const matching = props.templates.filter(
        (template) =>
            needle === "" ||
            template.label.toLowerCase().includes(needle) ||
            template.description.toLowerCase().includes(needle) ||
            template.group.toLowerCase().includes(needle)
    );

    const byGroup = new Map<string, WorkflowNodeTemplate[]>();
    for (const template of matching) {
        byGroup.set(template.group, [...(byGroup.get(template.group) ?? []), template]);
    }

    return [...byGroup.entries()]
        .sort(([a], [b]) => {
            const left = groupOrder.indexOf(a);
            const right = groupOrder.indexOf(b);
            if (left !== right) {
                return (left < 0 ? groupOrder.length : left) - (right < 0 ? groupOrder.length : right);
            }
            return a.localeCompare(b);
        })
        .map(([name, entries]) => ({ name, entries }));
});
</script>

<template>
    <div class="flex h-full min-h-0 flex-col">
        <div class="border-border border-b p-2">
            <Input
                v-model="query"
                placeholder="Search steps"
                class="h-8 text-sm"
                data-testid="workflow-picker-search"
            />
        </div>

        <ScrollArea class="min-h-0 flex-1">
            <div class="p-2">
                <section v-for="group in groups" :key="group.name" class="mb-3 last:mb-0">
                    <h3 class="text-muted-foreground px-1 pb-1 text-[11px] font-medium tracking-wide uppercase">
                        {{ group.name }}
                    </h3>
                    <button
                        v-for="template in group.entries"
                        :key="template.id"
                        type="button"
                        class="hover:bg-accent hover:text-accent-foreground flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left"
                        :data-testid="`workflow-template-${template.id}`"
                        :data-tip="template.description || undefined"
                        data-tip-side="left"
                        @click="emit('add', template)"
                    >
                        <component
                            :is="props.icon(template.icon ?? 'square-function')"
                            class="text-muted-foreground size-4 shrink-0"
                        />
                        <span class="min-w-0 truncate text-sm">{{ template.label }}</span>
                    </button>
                </section>

                <p v-if="groups.length === 0" class="text-muted-foreground p-2 text-sm">Nothing matches that.</p>
            </div>
        </ScrollArea>
    </div>
</template>
