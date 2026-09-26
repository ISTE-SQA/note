<script setup lang="ts">
import { NumberField, NumberFieldDecrement, NumberFieldIncrement, NumberFieldInput } from "@note/ui/number-field";
import { cn } from "@note/ui/lib/utils";
import { ChevronDown, ChevronUp } from "@lucide/vue";
import { computed, ref, type HTMLAttributes } from "vue";

/**
 * The one number box in the product (ADR 0004), over reka's `NumberField`.
 *
 * It replaced `<Input type="number">`, which looked right and had three faults that only a form full
 * of settings shows:
 *
 *  - **The wheel changed the value.** A focused native number input takes the wheel from the page, so
 *    scrolling a dialog with the pointer over a field silently edited it — and `ConfigureContainerDialog`
 *    *is* a scrolling dialog full of them. `disableWheelChange` is why this exists at all; the arrow
 *    keys still step, which is the half anybody wanted.
 *  - **The spinner appeared on hover.** Chrome draws its arrows only while the pointer or focus is on
 *    the field, so exactly one control in a column of them looked different from the rest at any
 *    moment. These are drawn by us, always, in the theme's own colours.
 *  - **`min`/`max` were decoration.** The native attributes constrain the arrows and nothing else: a
 *    typed 90000 stayed 90000. reka clamps on commit, so what is stored is inside the range the
 *    schema declared.
 *
 * **It looks like `Input`, deliberately** — the class list below is that component's, minus its
 * `file:` rules and plus room for the stepper. Two boxes stacked in one form must not be two designs,
 * and this is the only copy of those classes anywhere.
 *
 * **Blank is a value, when the caller says so.** `allowAll` turns an empty box into a meaningful
 * answer — "no limit" — with a pressed-looking All beside it, and that is the whole state: the toggle
 * is *on because the box is empty*, never separately. So typing a number turns it off and pressing it
 * clears the box, and neither needs the other to be kept in step. What "no limit" then means belongs
 * to whoever reads the setting; this component only knows that nothing was written.
 */

/**
 * Everything else the caller wrote — `aria-label`, `data-testid`, `name` — goes on the **input**,
 * because that is the control as far as anything outside is concerned. Left to Vue it would land on
 * the row that holds the box and the All toggle, and a `data-testid` would then name a `div`.
 */
defineOptions({ inheritAttrs: false });

const props = withDefaults(
    defineProps<{
        /** `undefined` is an empty box — which is a legal answer only when {@link allowAll} is set. */
        modelValue?: number;
        id?: string;
        min?: number;
        max?: number;
        step?: number;
        disabled?: boolean;
        placeholder?: string;
        class?: HTMLAttributes["class"];
        /** Draws the All toggle, and lets the box be emptied. */
        allowAll?: boolean;
        allLabel?: string;
        /**
         * What All puts back when it is switched off and nothing was ever typed — the schema's
         * default, usually. Without one the box goes back to `min`, and failing that stays empty.
         */
        fallback?: number;
    }>(),
    {
        modelValue: undefined,
        id: undefined,
        min: undefined,
        max: undefined,
        step: 1,
        placeholder: undefined,
        class: "",
        allLabel: "All",
        fallback: undefined
    }
);

const emit = defineEmits<{ "update:modelValue": [number | undefined] }>();

/** The last number that was in the box, so switching All off does not lose it. */
const previous = ref<number | undefined>(props.modelValue);

const isAll = computed(() => props.modelValue === undefined);

/**
 * `null` rather than `undefined` for an empty box.
 *
 * `NumberFieldRoot` decides *once, at setup* whether it is controlled — `passive: modelValue === void 0`
 * — so a field that starts empty would stop following this prop for the rest of its life. `null` is
 * the same empty box to everything downstream and is not `undefined`.
 */
const value = computed(() => props.modelValue ?? null);

function choose(next: number | undefined): void {
    if (next !== undefined) {
        previous.value = next;
    }
    emit("update:modelValue", next);
}

function toggleAll(): void {
    if (isAll.value) {
        emit("update:modelValue", previous.value ?? props.fallback ?? props.min);
    } else {
        previous.value = props.modelValue;
        emit("update:modelValue", undefined);
    }
}

/** `Input`'s own classes. `pr-9` is the stepper's column; everything else is that component's. */
const box = [
    "placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground",
    "dark:bg-input/30 border-input h-9 w-full min-w-0 rounded-md border bg-transparent py-1 pl-3 pr-9",
    "text-left text-base shadow-xs transition-[color,box-shadow] outline-none md:text-sm",
    "disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
    "focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-3",
    "aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive"
].join(" ");

/**
 * Undoes the CLI component's own placement, which puts one button at each end of the box.
 *
 * `ui/` is generated and never hand-edited, so the override is here — and it has to name every
 * property that layout sets (`absolute`, `top-1/2`, `right-0`, `-translate-y-1/2`, `p-3`), because
 * `cn` can only drop a class it sees a replacement for.
 */
const stepper = [
    "static top-auto right-auto left-auto translate-y-0 p-0",
    "flex flex-1 items-center justify-center text-muted-foreground transition-colors",
    "hover:text-foreground disabled:pointer-events-none disabled:opacity-30"
].join(" ");
</script>

<template>
    <div class="flex items-center gap-2">
        <NumberField
            :id="id"
            :model-value="value"
            :min="min"
            :max="max"
            :step="step"
            :disabled="disabled"
            disable-wheel-change
            :class="cn('min-w-0 flex-1 gap-0', props.class)"
            @update:model-value="choose"
        >
            <div class="relative">
                <NumberFieldInput
                    v-bind="$attrs"
                    :class="box"
                    :placeholder="allowAll ? (placeholder ?? allLabel) : placeholder"
                />
                <!-- Inside the border rather than over it, so the box's own focus ring is unbroken. -->
                <div
                    v-if="!disabled"
                    class="absolute inset-y-px right-px flex w-8 flex-col overflow-hidden rounded-r-md"
                >
                    <NumberFieldIncrement :class="stepper" aria-label="Increase">
                        <ChevronUp class="size-3.5" />
                    </NumberFieldIncrement>
                    <NumberFieldDecrement :class="stepper" aria-label="Decrease">
                        <ChevronDown class="size-3.5" />
                    </NumberFieldDecrement>
                </div>
            </div>
        </NumberField>

        <!-- Pressed *because the box is empty*: there is one state here, not two to keep in step. -->
        <button
            v-if="allowAll"
            type="button"
            :aria-pressed="isAll"
            :disabled="disabled"
            data-slot="number-input-all"
            class="h-9 shrink-0 rounded-md border px-3 text-sm transition-colors outline-none hover:bg-accent/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
            :class="isAll ? 'border-brand bg-(--brand-tint) font-medium' : 'text-muted-foreground'"
            @click="toggleAll"
        >
            {{ allLabel }}
        </button>
    </div>
</template>
