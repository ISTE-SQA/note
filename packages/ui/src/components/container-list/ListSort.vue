<script setup lang="ts" generic="Field extends string = ChildrenSort">
import { Button } from "@note/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger
} from "@note/ui/dropdown-menu";
import type { ChildrenSort, SortDirection } from "@note/protocol";
import type { SortField } from "./sort.js";
import { ArrowDownWideNarrow, ArrowUpNarrowWide } from "@lucide/vue";
import { computed } from "vue";

/**
 * How a listing is ordered: which field, and which way round.
 *
 * Two controls rather than one, because they are two questions and only one of them is asked often.
 * The field changes when somebody decides what they are looking for — "the newest thing in here",
 * "the one beginning with R" — and the direction is flipped repeatedly once they have decided, which
 * is why it is a button that is always visible rather than a fifth line in a menu nobody reopens.
 *
 * **The tree's own order is one of the choices, and it is the first one.** A folder's order is
 * something somebody dragged the rows into; a control that offered only name, edited and created
 * would make an authored order the one thing you cannot ask for back.
 *
 * The direction is worth naming rather than assuming: `asc` on a name is A→Z and on a date is oldest
 * first, which is the same sentence — smallest first — but reads as two opposite defaults. So the
 * label says what this ordering *does* ("Oldest first") rather than what it is called.
 *
 * **Any list's fields, not only a folder's.** `fields` replaces the container listing's four with
 * another list's own — a library sorts by author and year, which no folder has — so a list that is not
 * a page of children still gets this control rather than a lookalike of it.
 */
const props = defineProps<{ fields?: Record<Field, SortField> }>();
const sort = defineModel<Field>("sort", { required: true });
const direction = defineModel<SortDirection>("direction", { required: true });

/**
 * What each field is called, and what each direction of it means. Ordered as the menu lists them.
 *
 * The keys are the protocol's {@link ChildrenSort}, checked by the `Record` rather than imported as a
 * value: `@note/protocol` reaches this package as types only, and one runtime import of it here would
 * pull zod into every plugin bundle that draws a listing.
 */
const listingFields: Record<ChildrenSort, SortField> = {
    tree: { label: "Order", asc: "Tree order", desc: "Reversed" },
    title: { label: "Name", asc: "A to Z", desc: "Z to A" },
    updated: { label: "Edited", asc: "Oldest first", desc: "Newest first" },
    created: { label: "Created", asc: "Oldest first", desc: "Newest first" }
};

const fields = computed(() => (props.fields ?? listingFields) as Record<Field, SortField>);
const choices = computed(() => Object.entries(fields.value) as [Field, SortField][]);

const current = computed(() => fields.value[sort.value]);

const directionLabel = computed(() => (direction.value === "asc" ? current.value.asc : current.value.desc));

function flip(): void {
    direction.value = direction.value === "asc" ? "desc" : "asc";
}
</script>

<template>
    <div class="flex flex-none items-center gap-1" data-slot="list-sort">
        <DropdownMenu>
            <DropdownMenuTrigger as-child>
                <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    class="h-8 px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
                    :data-tip="`Sorted by ${current.label.toLowerCase()}`"
                    aria-label="Change how this list is sorted"
                    data-slot="list-sort-field"
                >
                    {{ current.label }}
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="w-40">
                <DropdownMenuRadioGroup v-model="sort">
                    <DropdownMenuRadioItem v-for="[field, meta] in choices" :key="field" :value="field">
                        {{ meta.label }}
                    </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>

        <!--
            One button that flips rather than two that set, because the two states are exclusive and a
            pair of them spends twice the width to say the same thing — in a bar that also has to hold
            a search field. The glyph is the state it is *in*, not the state it would move to: an icon
            that means "click me to reverse" is the one thing nobody reads the same way twice.
        -->
        <Button
            variant="ghost"
            size="icon"
            type="button"
            class="size-8 text-muted-foreground hover:text-foreground"
            :data-tip="directionLabel"
            :aria-label="`Sort direction: ${directionLabel}`"
            data-slot="list-sort-direction"
            @click="flip"
        >
            <ArrowUpNarrowWide v-if="direction === 'asc'" class="size-4" />
            <ArrowDownWideNarrow v-else class="size-4" />
        </Button>
    </div>
</template>
