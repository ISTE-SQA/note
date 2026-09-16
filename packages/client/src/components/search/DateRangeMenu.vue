<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";

/**
 * The inside of a date pill: four ranges people actually mean, and two fields for the ones they do not.
 *
 * One component for both pills (ADR 0182). "Changed" and "Created" ask different questions of the
 * index and are the same control, and the alternative — the markup twice — is two places to keep the
 * awkward bits in step: the native field that will not shrink below 158px, and the day widening.
 *
 * It works in days, `yyyy-mm-dd`, exactly as the date input produces them. Turning a day into an
 * instant is `toSearchQuery`'s, in one place, because the two bounds widen in opposite directions.
 */
const from = defineModel<string | undefined>("from");
const to = defineModel<string | undefined>("to");

const props = defineProps<{
    /** Distinguishes the two menus' field ids and test ids: `changed`, `created`. */
    name: string;
}>();

/**
 * The ranges people actually mean. "Changed in the last week" is a question; "changed after the third"
 * is that question already translated, and translating it is what a date field makes the user do.
 */
const quickRanges: { label: string; days: number }[] = [
    { label: "Today", days: 0 },
    { label: "Last 7 days", days: 7 },
    { label: "Last 30 days", days: 30 },
    { label: "Last year", days: 365 }
];

/** `yyyy-mm-dd` as the date inputs and the query want it, in the reader's own timezone. */
function isoDay(date: Date): string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function pickRange(days: number): void {
    const start = new Date();
    start.setDate(start.getDate() - days);
    from.value = isoDay(start);
    to.value = undefined;
}
</script>

<template>
    <div class="flex flex-col gap-3">
        <div class="flex flex-wrap gap-1.5">
            <Button
                v-for="range in quickRanges"
                :key="range.label"
                variant="outline"
                size="sm"
                class="h-7 rounded-full text-xs"
                :data-testid="`search-${props.name}-${range.days}`"
                @click="pickRange(range.days)"
            >
                {{ range.label }}
            </Button>
        </div>

        <!--
            A native date field will not shrink below the width of `mm/dd/yyyy` and its picker
            button — 158px here, in every locale — and `flex-1` cannot make it, since a flex item's
            automatic minimum is its content. Two of them in a `w-72` menu drew 49px past the right
            edge. So the menu is wide enough to hold both, and they wrap rather than overflow if it
            is ever squeezed narrower than that.
        -->
        <div class="flex flex-wrap items-end gap-2">
            <div class="flex min-w-40 flex-1 flex-col gap-1">
                <Label class="text-xs text-muted-foreground" :for="`search-${props.name}-from`">After</Label>
                <Input
                    :id="`search-${props.name}-from`"
                    :model-value="from ?? ''"
                    type="date"
                    class="h-8"
                    :data-testid="`search-${props.name}-from`"
                    @update:model-value="from = String($event) || undefined"
                />
            </div>
            <div class="flex min-w-40 flex-1 flex-col gap-1">
                <Label class="text-xs text-muted-foreground" :for="`search-${props.name}-to`">Before</Label>
                <Input
                    :id="`search-${props.name}-to`"
                    :model-value="to ?? ''"
                    type="date"
                    class="h-8"
                    :data-testid="`search-${props.name}-to`"
                    @update:model-value="to = String($event) || undefined"
                />
            </div>
        </div>
    </div>
</template>
