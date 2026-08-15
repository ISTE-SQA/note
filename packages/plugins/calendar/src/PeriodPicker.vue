<script setup lang="ts">
import { dismissible, keepOnScreen, type Anchor } from "./interaction";
import { addMonths, monthGrid, sameDay, sameMonth } from "./model";
import { computed, nextTick, onMounted, ref } from "vue";

/**
 * The go-to popup the heading opens: a miniature month you can pick a day out of.
 *
 * It has to be days rather than months, because the heading it hangs from is not always a month. In
 * week and day view "go to March" is not an instruction anybody can act on — it has to land on a
 * *day*, and choosing which one is exactly what the person opening this is trying to do. So the
 * month grid is one flip away instead of being the whole card: the header names the month, and
 * pressing it gives you twelve of them for the case the arrows are too slow for.
 *
 * Paging alone is fine for "last month" and hopeless for "next March" — eight presses, each
 * redrawing the grid you are trying to read. Between the two panes, anywhere is two clicks, and the
 * year is typeable for the case that is five presses of an arrow.
 */
const props = defineProps<{
    anchor: Date;
    today: Date;
    weekStartsOn: number;
    at: Anchor;
    locale: string;
}>();

const emit = defineEmits<{ pick: [day: Date]; cancel: [] }>();

/**
 * Escape while the year is being typed into means "put that back", not "close" — the edit is the
 * innermost thing open, and closing the whole card would throw away a gesture the user is halfway
 * through. A press outside is not ambiguous in the same way and always closes.
 */
const card = dismissible((reason) => {
    if (reason === "key" && editing.value) {
        cancelEditing();
        return;
    }
    emit("cancel");
});

/** Which half of the card is up, and which month it is showing. */
const pane = ref<"days" | "months">("days");
const shown = ref(new Date(props.anchor.getFullYear(), props.anchor.getMonth(), 1));

/**
 * The transition to use for the *next* change, set by whatever is about to cause it.
 *
 * Direction is not derivable from the values alone — going from December to January is a step
 * forward and a smaller month number — and a pane flip is not a direction at all, so each mover says
 * what it is doing rather than leaving the card to guess.
 */
const transition = ref("picker-next");

const weekdayNames = computed(() => {
    const format = new Intl.DateTimeFormat(props.locale, { weekday: "narrow" });
    return monthGrid(shown.value, props.weekStartsOn)[0].map((day) => format.format(day));
});

const weeks = computed(() => monthGrid(shown.value, props.weekStartsOn));

const monthLabel = computed(() =>
    new Intl.DateTimeFormat(props.locale, { month: "long", year: "numeric" }).format(shown.value)
);

const dayNumber = new Intl.NumberFormat();

const months = computed(() => {
    const format = new Intl.DateTimeFormat(props.locale, { month: "short" });
    return Array.from({ length: 12 }, (_, month) => {
        const date = new Date(shown.value.getFullYear(), month, 1);
        return { date, label: format.format(date) };
    });
});

/** Keyed so that a step *replaces* the grid rather than mutating it — the two then have something to slide past. */
const stageKey = computed(() => `${pane.value}-${shown.value.getTime()}`);

function stepMonth(by: number): void {
    transition.value = by > 0 ? "picker-next" : "picker-previous";
    shown.value = addMonths(shown.value, by);
}

/** Years outside this are not a calendar, they are a typo — `Date` itself gives up not far beyond. */
const earliest = 1;
const latest = 9999;

function goToYear(next: number): void {
    const clamped = Math.min(Math.max(next, earliest), latest);
    transition.value = clamped >= shown.value.getFullYear() ? "picker-next" : "picker-previous";
    shown.value = new Date(clamped, shown.value.getMonth(), 1);
}

function openMonths(): void {
    transition.value = "picker-fade";
    pane.value = "months";
}

/** Picking a month brings its days back rather than navigating: the day is still to be chosen. */
function showMonth(month: Date): void {
    transition.value = "picker-fade";
    shown.value = month;
    pane.value = "days";
}

function isOtherMonth(day: Date): boolean {
    return day.getMonth() !== shown.value.getMonth();
}

// --- typing a year ---------------------------------------------------------------------------------

const editing = ref(false);
const typed = ref("");
const field = ref<HTMLInputElement>();

/**
 * Set while Escape is throwing an edit away, and read by the blur it causes.
 *
 * Closing the field unfocuses it, so `@blur` fires *after* the cancel — and a blur that commits is
 * how "Escape" managed to apply the very number it was cancelling. The flag is the only thing that
 * can tell the two blurs apart: the one from clicking a month, which must commit, and this one.
 */
let abandoned = false;

async function startEditing(): Promise<void> {
    abandoned = false;
    typed.value = String(shown.value.getFullYear());
    editing.value = true;
    await nextTick();
    field.value?.focus();
    field.value?.select();
}

function cancelEditing(): void {
    abandoned = true;
    editing.value = false;
}

/**
 * Commits what was typed, ignoring anything that is not a year. Blur commits as well as Enter, so
 * clicking straight from the field onto a month does what it looks like it does rather than
 * discarding the year that month was meant to be in.
 */
function commit(): void {
    if (abandoned) {
        abandoned = false;
        return;
    }
    const parsed = Number.parseInt(typed.value, 10);
    if (Number.isFinite(parsed)) {
        goToYear(parsed);
    }
    editing.value = false;
}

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
        aria-label="Go to a day"
    >
        <div class="picker-head">
            <button
                class="calendar-button"
                type="button"
                :aria-label="pane === 'days' ? 'Previous month' : 'Previous year'"
                @click="pane === 'days' ? stepMonth(-1) : goToYear(shown.getFullYear() - 1)"
            >
                ‹
            </button>

            <input
                v-if="editing"
                ref="field"
                v-model="typed"
                class="picker-year-field"
                type="text"
                inputmode="numeric"
                maxlength="4"
                aria-label="Year"
                @keydown.enter.prevent="commit"
                @blur="commit"
            />
            <button
                v-else-if="pane === 'days'"
                class="picker-title"
                type="button"
                data-tip="Pick a month"
                @click="openMonths"
            >
                {{ monthLabel }}
            </button>
            <button
                v-else
                class="picker-title"
                type="button"
                data-tip="Type a year"
                aria-label="Year, press to type one"
                @click="startEditing"
            >
                {{ shown.getFullYear() }}
            </button>

            <button
                class="calendar-button"
                type="button"
                :aria-label="pane === 'days' ? 'Next month' : 'Next year'"
                @click="pane === 'days' ? stepMonth(1) : goToYear(shown.getFullYear() + 1)"
            >
                ›
            </button>
        </div>

        <div class="picker-stage">
            <Transition :name="transition">
                <div :key="stageKey" class="picker-pane">
                    <template v-if="pane === 'days'">
                        <div class="picker-weekdays">
                            <span v-for="(name, index) in weekdayNames" :key="index" class="picker-weekday">
                                {{ name }}
                            </span>
                        </div>
                        <div class="picker-days">
                            <button
                                v-for="day in weeks.flat()"
                                :key="day.toISOString()"
                                class="picker-day"
                                :class="{
                                    'is-other-month': isOtherMonth(day),
                                    'is-active': sameDay(day, anchor),
                                    'is-today': sameDay(day, today)
                                }"
                                type="button"
                                @click="emit('pick', day)"
                            >
                                {{ dayNumber.format(day.getDate()) }}
                            </button>
                        </div>
                    </template>

                    <div v-else class="picker-months">
                        <button
                            v-for="month in months"
                            :key="month.label"
                            class="picker-month"
                            :class="{
                                'is-active': sameMonth(month.date, anchor),
                                'is-today': sameMonth(month.date, today)
                            }"
                            type="button"
                            @click="showMonth(month.date)"
                        >
                            {{ month.label }}
                        </button>
                    </div>
                </div>
            </Transition>
        </div>
    </div>
</template>
