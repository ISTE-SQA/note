<script setup lang="ts">
import { ChevronLeft, ChevronRight } from "@lucide/vue";
import { Button } from "@note/ui/button";
import { elementOf } from "@note/ui/lib/element";
import { Input } from "@note/ui/input";
import { pickerCellClass } from "@note/ui/date-time";
import { Popover, PopoverAnchor, PopoverContent } from "@note/ui/popover";
import { Tabs, TabsList, TabsTrigger } from "@note/ui/tabs";
import { anchorAt } from "@note/ui/lib/anchor";
import { type Anchor, type CalendarMode } from "../lib/interaction";
import { MiniMonth } from "@note/ui/date-time";
import { addMonths, sameMonth } from "../lib/model";
import { computed, nextTick, ref } from "vue";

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
    /**
     * The view the calendar is in, when this card is also where the view is changed — the phone's
     * header, which has room for the heading and the arrows and nothing else. Leave it out and the card
     * is only the go-to it is on the desktop, where the switch sits in the bar.
     */
    mode?: CalendarMode;
    /**
     * How the card sits against `at`: under the start of a heading that starts the bar (the desktop),
     * or centred under one that is centred in it (the phone), so the card reads as coming out of it.
     */
    align?: "start" | "center";
}>();

const emit = defineEmits<{ pick: [day: Date]; cancel: []; mode: [next: CalendarMode]; today: [] }>();

const VIEWS: { value: CalendarMode; label: string }[] = [
    { value: "month", label: "Month" },
    { value: "week", label: "Week" },
    { value: "day", label: "Day" }
];

/**
 * Escape while the year is being typed into means "put that back", not "close" — the edit is the
 * innermost thing open, and closing the whole card would throw away a gesture the user is halfway
 * through. A press outside is not ambiguous in the same way and always closes.
 *
 * reka splits the two for us: `escapeKeyDown` is cancellable, so declining it there leaves the card
 * up, while a press outside goes through `update:open` and is never intercepted.
 */
function onEscape(event: KeyboardEvent): void {
    if (editing.value) {
        event.preventDefault();
        cancelEditing();
    }
}

const reference = anchorAt(() => ({ x: props.at.x, y: props.at.y }));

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

const monthLabel = computed(() =>
    new Intl.DateTimeFormat(props.locale, { month: "long", year: "numeric" }).format(shown.value)
);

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

// --- typing a year ---------------------------------------------------------------------------------

/** The one shape the title wears in both panes, so they cannot drift apart. */
const TITLE = "flex-1 px-2 py-[0.1875rem] font-semibold tabular-nums";

const editing = ref(false);
const typed = ref("");
const fieldRef = ref<unknown>();

/** What both callers here want: the `<input>` itself, not the component ({@link elementOf}). */
const field = computed(() => elementOf<HTMLInputElement>(fieldRef.value));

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

/**
 * Onto the day the calendar is pointed at, rather than onto the card.
 *
 * The card comes from the event rather than from a template ref, and that is not a shortcut: reka's
 * `PopoverContent` renders through a portal, so a `ref` on it yields a component whose `$el` is the
 * portal's anchor and not an element — `$el?.querySelector is not a function`, which is the same trap
 * `DateField` records for `Button`. `openAutoFocus` is dispatched on the content node itself.
 */
async function focusActive(event: Event): Promise<void> {
    const card = event.target;
    await nextTick();
    if (card instanceof HTMLElement) {
        card.querySelector<HTMLButtonElement>(".is-active")?.focus();
    }
}
</script>

<template>
    <Popover :open="true" @update:open="(value: boolean) => !value && emit('cancel')">
        <PopoverAnchor :reference="reference" />
        <PopoverContent
            class="flex w-[16.5rem] flex-col gap-2 rounded-[var(--radius)] p-2.5 shadow-[0_8px_24px_rgb(0_0_0/12%)]"
            :align="align ?? 'start'"
            aria-label="Go to a day"
            @escape-key-down="onEscape"
            @open-auto-focus.prevent="focusActive($event)"
        >
            <div v-if="mode" class="flex items-center gap-1.5">
                <Tabs
                    :model-value="mode"
                    class="min-w-0 flex-1"
                    @update:model-value="emit('mode', $event as CalendarMode)"
                >
                    <TabsList class="w-full">
                        <TabsTrigger
                            v-for="view in VIEWS"
                            :key="view.value"
                            :value="view.value"
                            :data-testid="`calendar-view-${view.value}`"
                        >
                            {{ view.label }}
                        </TabsTrigger>
                    </TabsList>
                </Tabs>
                <Button variant="outline" size="sm" type="button" @click="emit('today')">Today</Button>
            </div>
            <div class="flex items-center justify-between gap-1.5">
                <!-- `ghost` and `icon-sm`, which is what an arrow inside a popup is everywhere else:
                     square, the height of the label it flanks, and no border of its own competing with
                     the card's. -->
                <Button
                    variant="ghost"
                    size="icon-sm"
                    type="button"
                    :aria-label="pane === 'days' ? 'Previous month' : 'Previous year'"
                    @click="pane === 'days' ? stepMonth(-1) : goToYear(shown.getFullYear() - 1)"
                >
                    <ChevronLeft />
                </Button>

                <Input
                    v-if="editing"
                    ref="fieldRef"
                    v-model="typed"
                    class="h-8 flex-1 px-2 py-[0.1875rem] text-center font-semibold tabular-nums"
                    type="text"
                    inputmode="numeric"
                    maxlength="4"
                    aria-label="Year"
                    @keydown.enter.prevent="commit"
                    @blur="commit"
                />
                <!--
                    The title between the arrows is a `Button` like the arrows are, and was a
                    `<button>` with their look spelled out — twice, once per pane, so the two copies
                    could drift apart without either one looking wrong. `ghost` is what those forty
                    characters were saying; the overrides are what this one genuinely differs on.
                -->
                <Button
                    v-else-if="pane === 'days'"
                    variant="ghost"
                    size="sm"
                    :class="TITLE"
                    type="button"
                    data-tip="Pick a month"
                    @click="openMonths"
                >
                    {{ monthLabel }}
                </Button>
                <Button
                    v-else
                    variant="ghost"
                    size="sm"
                    :class="TITLE"
                    type="button"
                    data-tip="Type a year"
                    aria-label="Year, press to type one"
                    @click="startEditing"
                >
                    {{ shown.getFullYear() }}
                </Button>

                <Button
                    variant="ghost"
                    size="icon-sm"
                    type="button"
                    :aria-label="pane === 'days' ? 'Next month' : 'Next year'"
                    @click="pane === 'days' ? stepMonth(1) : goToYear(shown.getFullYear() + 1)"
                >
                    <ChevronRight />
                </Button>
            </div>

            <!-- As tall as the *day* grid, which is the taller of the two panes, so flipping to the
                 months does not make the card jump under the pointer that flipped it. -->
            <div class="relative grid min-h-48 overflow-hidden">
                <Transition :name="transition">
                    <div :key="stageKey">
                        <MiniMonth
                            v-if="pane === 'days'"
                            :month="shown"
                            :selected="anchor"
                            :today="today"
                            :week-starts-on="weekStartsOn"
                            :locale="locale"
                            @pick="emit('pick', $event)"
                        />

                        <!-- Three rows in a stage sized for six, centred in what is left rather than
                             hugging the top of it. `flex-1` and not a percentage height: the pane is a
                             flex column, and a percentage on one of its children has nothing to resolve
                             against — the months sat at the top with a hole under them until this was a
                             grow instead. -->
                        <div v-else class="grid flex-1 grid-cols-4 content-center gap-1">
                            <button
                                v-for="month in months"
                                :key="month.label"
                                :class="
                                    pickerCellClass('month', {
                                        active: sameMonth(month.date, anchor),
                                        today: sameMonth(month.date, today)
                                    })
                                "
                                type="button"
                                @click="showMonth(month.date)"
                            >
                                {{ month.label }}
                            </button>
                        </div>
                    </div>
                </Transition>
            </div>
        </PopoverContent>
    </Popover>
</template>
