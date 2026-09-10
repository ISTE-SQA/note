<script setup lang="ts">
import { monthGrid, sameDay } from "../lib/model";
import { pickerCellClass } from "../lib/picker";
import { computed } from "vue";

/**
 * Six weeks of small day buttons: the grid the go-to popup and the date field both draw.
 *
 * One component because they are the same picture answering the same question — "which day?" — and
 * two copies would drift within a milestone, in the way that leaves one of them marking today and
 * the other not.
 *
 * It knows nothing about what picking a day *means*. The popup that owns it decides whether that
 * navigates the calendar or fills in a field, which is why this emits a `Date` and holds no state.
 */
const props = defineProps<{
    /** Any day in the month to draw. */
    month: Date;
    /** The day drawn as chosen, if there is one. */
    selected?: Date;
    today: Date;
    weekStartsOn: number;
    locale: string;
}>();

const emit = defineEmits<{ pick: [day: Date] }>();

const weeks = computed(() => monthGrid(props.month, props.weekStartsOn));

const weekdayNames = computed(() => {
    const format = new Intl.DateTimeFormat(props.locale, { weekday: "narrow" });
    return weeks.value[0].map((day) => format.format(day));
});

const dayNumber = new Intl.NumberFormat();

function isOtherMonth(day: Date): boolean {
    return day.getMonth() !== props.month.getMonth();
}
</script>

<template>
    <div class="select-none">
        <div class="grid grid-cols-7 gap-px">
            <span
                v-for="(name, index) in weekdayNames"
                :key="index"
                class="text-center text-[0.6875rem] text-muted-foreground"
            >
                {{ name }}
            </span>
        </div>
        <div class="grid grid-cols-7 gap-px">
            <button
                v-for="day in weeks.flat()"
                :key="day.toISOString()"
                :class="
                    pickerCellClass('day', {
                        active: selected ? sameDay(day, selected) : false,
                        today: sameDay(day, today),
                        otherMonth: isOtherMonth(day)
                    })
                "
                type="button"
                @click="emit('pick', day)"
            >
                {{ dayNumber.format(day.getDate()) }}
            </button>
        </div>
    </div>
</template>
