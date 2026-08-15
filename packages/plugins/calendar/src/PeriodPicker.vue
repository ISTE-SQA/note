<script setup lang="ts">
import { dismissible, keepOnScreen, type Anchor } from "./interaction";
import { sameMonth } from "./model";
import { computed, nextTick, onMounted, ref } from "vue";

/**
 * The jump-to-month popup the heading opens.
 *
 * Paging is the only way to get anywhere otherwise, and it is fine for "last month" and hopeless for
 * "next March" — eight clicks, each of which redraws the grid you are trying to read. A year of
 * months on one card is one click for any of them, and the year arrows make the rest a second.
 *
 * The heading is the control because that is what it names. A calendar that puts its date at the top
 * and does not let you touch it is asking you to use the arrows and count.
 */
const props = defineProps<{ anchor: Date; today: Date; at: Anchor; locale: string }>();

const emit = defineEmits<{ pick: [month: Date]; cancel: [] }>();

const card = dismissible(() => emit("cancel"));

/** The year on show, which is not the anchor's once the arrows have been used. */
const year = ref(props.anchor.getFullYear());

const months = computed(() => {
    const format = new Intl.DateTimeFormat(props.locale, { month: "short" });
    return Array.from({ length: 12 }, (_, month) => {
        const date = new Date(year.value, month, 1);
        return { date, label: format.format(date) };
    });
});

const position = ref<{ left: number; top: number }>({ left: props.at.x, top: props.at.y });

onMounted(async () => {
    await nextTick();
    if (card.value) {
        position.value = keepOnScreen(card.value, props.at);
        card.value.querySelector<HTMLButtonElement>(".is-active")?.focus();
    }
});
</script>

<template>
    <div
        ref="card"
        class="picker"
        :style="{ left: `${position.left}px`, top: `${position.top}px` }"
        role="dialog"
        aria-label="Go to month"
    >
        <div class="picker-years">
            <button class="calendar-button" type="button" aria-label="Previous year" @click="year -= 1">‹</button>
            <span class="picker-year">{{ year }}</span>
            <button class="calendar-button" type="button" aria-label="Next year" @click="year += 1">›</button>
        </div>
        <div class="picker-months">
            <button
                v-for="month in months"
                :key="month.label"
                class="picker-month"
                :class="{
                    'is-active': sameMonth(month.date, anchor),
                    'is-today': sameMonth(month.date, today)
                }"
                type="button"
                @click="emit('pick', month.date)"
            >
                {{ month.label }}
            </button>
        </div>
    </div>
</template>
