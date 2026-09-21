<script setup lang="ts">
import { ScrollArea } from "@note/ui/scroll-area";
import { Input } from "@note/ui/input";
import type { WorkflowNodeTemplate } from "@note/protocol";
import { computed, onBeforeUnmount, ref, type Component } from "vue";
import TemplatePreview from "./TemplatePreview.vue";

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
 * **A row is one line, and what it will insert is on hover.** It used to be two lines with the
 * sentence clamped underneath, which made a list of thirty steps four screens long and — because every
 * row was two-thirds explanation — made scanning for a name into reading. The sentence still matters
 * when you do not know what a step is; it does not matter at all when you are looking for the one you
 * already know.
 *
 * The hover used to be `data-tip`, the shell's own label, which is right for a control whose meaning
 * is a sentence and wrong for this: choosing a step is a question about its **ports and its risk**,
 * and neither fits in a tooltip. `TemplatePreview.vue` draws the box that is about to appear instead.
 * See {@link point} for the delay, which is the part that had to be got right twice.
 */

const props = defineProps<{
    templates: readonly WorkflowNodeTemplate[];
    /** `ctx.ui.icon`: the catalogue names its glyphs at runtime, so they are resolved by the shell. */
    icon: (name: string) => Component;
}>();
const emit = defineEmits<{ add: [template: WorkflowNodeTemplate] }>();

const query = ref("");

/**
 * Which row is being pointed at, and where its card goes.
 *
 * The anchor is measured from the row at the moment the pointer settles, in **viewport** coordinates,
 * because the card is `position: fixed` — see the note in `TemplatePreview.vue` about why it cannot be
 * absolute. Measured per hover rather than tracked: the list scrolls, and a card that has to follow a
 * scroll is a card that will lag one frame behind it.
 */
const preview = ref<{ template: WorkflowNodeTemplate; at: { left: number; top: number } }>();
let timer: number | undefined;

/**
 * How long a pointer has to rest on a row before its card appears.
 *
 * The delay exists so that a pointer travelling down thirty rows to reach the search box does not
 * strobe thirty cards on its way past. It was 220ms, which is what a *tooltip* wants and far too long
 * here: this card is not an afterthought attached to a control, it is the answer to the question the
 * list is being read to settle, so a person hovering a row is already waiting for it. A fifth of a
 * second of nothing reads as the card not existing, and the row gets clicked instead.
 *
 * `again` is the other half, and it matters more than the number. Once a card is up, moving to the
 * next row swaps it **immediately**: the pointer is plainly reading the list rather than crossing it,
 * and re-serving the delay per row would make comparing two steps feel like wading. It is the same
 * rule every menu with submenus uses, and the reason a tooltip group has a "skip" delay at all.
 */
const openDelay = 70;
const againDelay = 0;

/** Wide enough for the card and the gap it stands off by. Agrees with `w-72` in the preview. */
const previewWidth = 288;
const gap = 8;

function point(template: WorkflowNodeTemplate, event: Event): void {
    const row = event.currentTarget as HTMLElement | null;
    // A finger has no hover: its `pointerenter`, and the focus its tap gives the row, are the tap
    // that adds the step, and a card opening under it covered the rows being picked from. Focus from
    // the keyboard is `:focus-visible` and still opens it.
    const touched = event instanceof PointerEvent && event.pointerType === "touch";
    if (!row || touched || (event.type === "focus" && !row.matches(":focus-visible"))) {
        return;
    }
    const box = row.getBoundingClientRect();
    window.clearTimeout(timer);
    timer = window.setTimeout(
        () => {
            /*
             * To the **left** of the row, because the panel is against the right edge of the pane: a card
             * on the right would be off screen every time. It flips back to the right only when there is
             * genuinely no room on the left, which is a pane narrower than the card.
             */
            const left = box.left - previewWidth - gap;
            const top = Math.max(gap, Math.min(box.top - 8, window.innerHeight - 260 - gap));
            preview.value = {
                template,
                at: { left: left < gap ? Math.min(box.right + gap, window.innerWidth - previewWidth - gap) : left, top }
            };
        },
        preview.value ? againDelay : openDelay
    );
}

/**
 * Leaving a row.
 *
 * Deferred rather than immediate, and by longer than {@link openDelay} on purpose: moving between two
 * rows fires `pointerleave` on the first before `pointerenter` on the second, so closing at once would
 * blink the card out and back on every row a pointer crosses. The pending close is cancelled by the
 * next `point`, which is what makes the swap look like one card moving rather than two appearing.
 */
function unpoint(): void {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => (preview.value = undefined), 120);
}

onBeforeUnmount(() => window.clearTimeout(timer));

/** Triggers first, then the hand-written kinds, then everything a plugin contributed, alphabetically. */
const groupOrder = ["Triggers", "Steps", "Logic", "Text & numbers", "Containers"];

/**
 * What a query is matched against — and `id` is in the list for a reason that cost a test.
 *
 * The rows are labelled for a reader now ("Move a container to the trash") rather than by the name
 * the operation has in the registry (`delete_container`). That is the right thing on the row and it
 * silently broke the search: somebody typing **"delete"** — the word for the thing, and the word
 * anybody who has seen the API types — got "Nothing matches that", because the only place the string
 * still appears is the id.
 *
 * So the id is matched too. It is not shown, it costs nothing, and it means the two vocabularies both
 * work: the one a person reads off the list, and the one they already know the operation by.
 */
const groups = computed(() => {
    const needle = query.value.trim().toLowerCase();
    const matching = props.templates.filter(
        (template) =>
            needle === "" ||
            template.label.toLowerCase().includes(needle) ||
            template.description.toLowerCase().includes(needle) ||
            template.group.toLowerCase().includes(needle) ||
            template.id.toLowerCase().includes(needle)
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
                        @click="emit('add', template)"
                        @pointerenter="point(template, $event)"
                        @pointerleave="unpoint"
                        @focus="point(template, $event)"
                        @blur="unpoint"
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

        <TemplatePreview v-if="preview" :template="preview.template" :icon="props.icon" :at="preview.at" />
    </div>
</template>
