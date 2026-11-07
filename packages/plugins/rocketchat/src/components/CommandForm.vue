<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Checkbox } from "@note/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { ScrollArea } from "@note/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import { Textarea } from "@note/ui/textarea";
import { MarkdownView } from "@note/editor-document";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { Loader2 } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import BlockControl from "./BlockControl.vue";
import { fromRocketChat } from "../lib/outbound";
import {
    fieldKey,
    formFields,
    matchAnswers,
    missingFields,
    readForm,
    readFormValues,
    valueOf,
    type FormValues,
    type UiViewBlock
} from "../lib/surface";
import { pressKey, type UiButton, type UiElement, type UiSelect, type UiText } from "../lib/uikit";

/**
 * A form an app opened, held by a draft (ADR 0231) — what RocketChat draws as a popup after `/poll`.
 *
 * **Closing it keeps it.** The form, and everything typed into it, is on the draft: "Keep as draft"
 * (or Escape, or a click outside) closes the window and leaves the draft in the room's composer, where
 * it says it holds an unsubmitted form and opens it again. Nothing reaches RocketChat until Submit, and
 * Discard is the only way to throw it away.
 *
 * **What the assistant drafted is filled in.** A draft's `answers` are put into the fields they name
 * (`matchAnswers`), and an answer with no field to go in — the poll app draws two options until
 * "Add a choice" is pressed — is listed above the form rather than dropped or sent. What is submitted
 * is what is on screen.
 *
 * Presses inside the form ("Add a choice", the poll's mode menu) and the submit go to the service,
 * which checks them against the view it stored and redraws the form from the app's answer.
 */
const props = defineProps<{
    ctx: ContainerContext;
    /** The room the draft is in — what every call is made on, so the platform checks this person may post. */
    roomId: string;
    draftId: string;
    open: boolean;
}>();

const emit = defineEmits<{ "update:open": [open: boolean] }>();

const draft = shallowRef<Container>();
/** What was typed here since the form was opened, over what the draft had stored. Saved shortly after. */
const edits = ref<FormValues>({});
/** The fields the app or the form refused, by field key. */
const errors = ref<Record<string, string>>({});
const failure = ref("");
/** What is waiting on the service: `submit`, or the press key of a control. */
const busy = ref("");

const config = computed(() => (draft.value?.config as Record<string, unknown> | null) ?? {});
const form = computed(() => readForm(config.value));
const view = computed(() => form.value?.view);
const stored = computed(() => readFormValues(config.value));
const typed = computed<FormValues>(() => ({ ...stored.value, ...edits.value }));
const filled = computed(() =>
    view.value ? matchAnswers(view.value, config.value.answers, typed.value) : { values: {}, unmatched: [] }
);
const values = computed(() => filled.value.values);
/** Drafted values for fields the form does not have yet — the poll's third and fourth option. */
const waiting = computed(() =>
    filled.value.unmatched.filter((entry) => entry.reason === "no-field").map((entry) => entry.value)
);
/** Drafted choices a field does not offer. */
const refusedChoices = computed(() => filled.value.unmatched.filter((entry) => entry.reason === "no-option"));
/** "— press “Add a choice” once for each." after what is still to add, or just the full stop. */
const addHint = computed(() => {
    if (adders.value.length === 0) {
        return ".";
    }
    const press = adders.value.map((label) => `“${label}”`).join(" or ");
    return ` — press ${press}${waiting.value.length > 1 ? " once for each" : ""}.`;
});
/** The form's buttons, which are what adds a field when one does ("Add a choice"). */
const buttons = computed(() =>
    (view.value?.blocks ?? []).flatMap((block) =>
        block.type === "actions" ? block.elements.filter((element) => element.type === "button") : []
    )
);
const adders = computed(() =>
    buttons.value.flatMap((element) => (element.type === "button" ? [element.text.text] : []))
);
/**
 * Every field's value as it is on screen, the app's own initial values included — what goes with a
 * press and a submit. RocketChat's client keeps the form's state across a redraw, and an app relies
 * on that: the poll app redraws "Add a choice" without the question it filled in from `/poll Lunch?`,
 * so a question that was never typed over would otherwise be gone.
 */
const shown = computed<FormValues>(() => {
    const all: FormValues = {};
    for (const field of fields.value) {
        const value = valueOf(field, values.value);
        if (value !== undefined) {
            all[field.key] = value;
        }
    }
    return all;
});
const fields = computed(() => (view.value ? formFields(view.value) : []));
const fieldsByKey = computed(() => new Map(fields.value.map((field) => [field.key, field])));
const offline = computed(() => props.ctx.core.reachability.value === "offline");
const command = computed(() =>
    form.value?.command ? `/${form.value.command}${form.value.args ? ` ${form.value.args}` : ""}` : ""
);

async function load(): Promise<void> {
    const found = await props.ctx.containers.get(props.draftId).catch(() => undefined);
    if (!found || found.deletedAt) {
        draft.value = undefined;
        if (props.open) {
            emit("update:open", false);
        }
        return;
    }
    draft.value = found;
}

watch(
    () => [props.draftId, props.open] as const,
    ([, open], previous) => {
        if (!previous || previous[0] !== props.draftId) {
            edits.value = {};
            errors.value = {};
            failure.value = "";
        }
        if (open) {
            void load();
        }
    },
    { immediate: true }
);

let stopChanges: (() => void) | undefined;
onMounted(() => {
    // The service redraws the form on the draft (a press, a refused submit); every window follows it.
    stopChanges = props.ctx.containers.onChanged((event) => {
        if (event.containerId === props.draftId && event.change !== "content") {
            void load();
        }
    });
});

let saveTimer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => {
    stopChanges?.();
    if (saveTimer) {
        clearTimeout(saveTimer);
        void save();
    }
});

/**
 * What was typed, onto the draft — over what the draft says now, so the form the service may have
 * redrawn a moment ago is kept. Once a pause, not once a key (ADR 0110): it is one bounded value.
 */
async function save(): Promise<void> {
    saveTimer = undefined;
    const pending = { ...edits.value };
    if (Object.keys(pending).length === 0) {
        return;
    }
    try {
        const fresh = await props.ctx.containers.get(props.draftId);
        const current = (fresh.config as Record<string, unknown> | null) ?? {};
        await props.ctx.containers.update(props.draftId, {
            config: { ...current, formValues: { ...readFormValues(current), ...pending } }
        });
    } catch {
        // The next keystroke, or the submit, carries it; nothing typed is lost from this window.
    }
}

function setValue(key: string, value: string | string[]): void {
    edits.value = { ...edits.value, [key]: value };
    if (errors.value[key]) {
        const { [key]: _gone, ...rest } = errors.value;
        errors.value = rest;
    }
    if (saveTimer) {
        clearTimeout(saveTimer);
    }
    saveTimer = setTimeout(() => void save(), 600);
}

function textOf(key: string): string {
    const value = values.value[key] ?? fieldsByKey.value.get(key)?.initial;
    return typeof value === "string" ? value : "";
}

function listOf(key: string): string[] {
    const value = values.value[key] ?? fieldsByKey.value.get(key)?.initial;
    return Array.isArray(value) ? value : [];
}

function toggle(key: string, option: string, on: boolean): void {
    const now = listOf(key).filter((entry) => entry !== option);
    setValue(key, on ? [...now, option] : now);
}

function markdown(text: UiText): string {
    return fromRocketChat(text.text);
}

function keyOfInput(block: UiViewBlock): string {
    return block.type === "input" && block.element.type !== "unsupported"
        ? fieldKey(block.blockId, block.element.actionId)
        : "";
}

/** The words of RocketChat's refusal, put against the field it names (`actionId`, or the whole key). */
function placeErrors(byApp: Record<string, string> | undefined): void {
    const placed: Record<string, string> = {};
    for (const [name, said] of Object.entries(byApp ?? {})) {
        const field = fields.value.find((candidate) => candidate.key === name || candidate.actionId === name);
        if (field) {
            placed[field.key] = said;
        }
    }
    errors.value = placed;
}

type Answer = {
    form?: boolean;
    done?: boolean;
    closed?: boolean;
    said?: string[];
    refused?: string;
    fields?: Record<string, string>;
} | null;

async function call(action: "formAction" | "submitForm", payload: Record<string, unknown>): Promise<Answer> {
    return (await props.ctx.rpc({
        containerId: props.roomId,
        action,
        payload: { draftId: props.draftId, values: shown.value, ...payload }
    })) as Answer;
}

/**
 * **What the assistant drafted, carried out the way the person would** (ADR 0231), when the form is
 * opened. Two kinds of press, both of them the app's own controls and neither the submit — a modal's
 * submit is not in its blocks at all, it is the footer's button:
 *
 * - **A menu the assistant set** is pressed with that value, not only shown with it, so an app that
 *   redraws its form on the menu does so (the poll app takes the options away for "1-to-5"). Once per
 *   menu and value in this window, and never one the person has changed since.
 * - **A numbered row the answers run past** — `poll/option-2`, `poll/option-3` behind two fields — is
 *   grown with a button of the form, pressed once per waiting answer, and the answers fall into the
 *   fields as they appear (`matchAnswers`). Which button is not known in advance, so the likeliest is
 *   tried first (one that says "add", "more", "new", or shares a word with the row), and a button whose
 *   press added no field is not tried again.
 *
 * Stops at a refusal, when nothing waits, when no button is left to try, at twenty presses, offline,
 * and while anything else is in flight.
 */
let carrying = false;
/** Menus already pressed with the assistant's value, per draft: `draftId/key=value`. */
const menusPressed = new Set<string>();

/** A waiting answer that is the next field of a row on screen: `poll/option-2` while `-1` is drawn. */
function nextWaiting(): { field: string; row: string } | undefined {
    for (const entry of filled.value.unmatched) {
        const numbered = entry.reason === "no-field" ? /^(.*?[^\d])(\d+)$/.exec(entry.field) : null;
        if (numbered && fieldsByKey.value.has(`${numbered[1]}${Number(numbered[2]) - 1}`)) {
            return { field: entry.field, row: numbered[1]! };
        }
    }
    return undefined;
}

/** The form's buttons, the likeliest to add a field to `row` first. */
function buttonsFor(row: string): UiButton[] {
    const words = (text: string): string[] =>
        text
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter((word) => word.length > 2);
    const rowWords = new Set([
        ...words(row),
        ...fields.value.filter((field) => field.key.startsWith(row)).flatMap((field) => words(field.label))
    ]);
    const score = (button: UiButton): number => {
        const said = words(`${button.text.text} ${button.actionId}`);
        return (
            (said.some((word) => ["add", "more", "new", "another", "plus"].includes(word)) ? 2 : 0) +
            (said.some((word) => rowWords.has(word) || rowWords.has(word.replace(/s$/, ""))) ? 1 : 0)
        );
    };
    return buttons.value
        .filter((element): element is UiButton => element.type === "button")
        .map((button, index) => ({ button, index, score: score(button) }))
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .map((entry) => entry.button);
}

async function carryOutDrafted(): Promise<void> {
    if (carrying || busy.value || offline.value || !props.open || !view.value) {
        return;
    }
    carrying = true;
    let presses = 0;
    try {
        // Menus first: a redraw on a menu can change which fields there are at all.
        const drafted = matchAnswers(view.value, config.value.answers).values;
        for (const field of fields.value) {
            const wanted = drafted[field.key];
            if (!field.pressed || typeof wanted !== "string" || wanted === field.initial) {
                continue;
            }
            const typedNow = typed.value[field.key];
            const memo = `${props.draftId}/${field.key}=${wanted}`;
            if ((typedNow !== undefined && typedNow !== wanted) || menusPressed.has(memo)) {
                continue;
            }
            const select = selectFor(field.key);
            if (!select || presses >= 20) {
                continue;
            }
            menusPressed.add(memo);
            presses += 1;
            await press(select, wanted);
            if (failure.value) {
                return;
            }
        }
        // Then the rows the answers run past.
        const fruitless = new Set<string>();
        for (let waiting = nextWaiting(); waiting && presses < 20; waiting = nextWaiting()) {
            const button = buttonsFor(waiting.row).find(
                (candidate) => !fruitless.has(pressKey(candidate, candidate.value))
            );
            if (!button) {
                return;
            }
            const before = fields.value.length;
            presses += 1;
            await press(button, button.value);
            if (failure.value) {
                return;
            }
            if (fields.value.length <= before) {
                fruitless.add(pressKey(button, button.value));
            }
        }
    } finally {
        carrying = false;
    }
}

/** The menu in a row of actions that is the field `key`. */
function selectFor(key: string): UiSelect | undefined {
    for (const block of view.value?.blocks ?? []) {
        if (block.type !== "actions") {
            continue;
        }
        for (const element of block.elements) {
            if (
                element.type !== "button" &&
                "actionId" in element &&
                fieldKey(element.blockId, element.actionId) === key
            ) {
                return element as UiSelect;
            }
        }
    }
    return undefined;
}

watch(
    () => [view.value, props.open] as const,
    ([shown, open]) => {
        if (shown && open) {
            void carryOutDrafted();
        }
    }
);

/** Something inside the form was pressed: the app answers, usually with the form redrawn. */
async function press(element: UiElement, value: string | undefined): Promise<void> {
    if (busy.value || offline.value || !("appId" in element)) {
        return;
    }
    busy.value = pressKey(element, value);
    failure.value = "";
    try {
        const answer = await call("formAction", { blockId: element.blockId, actionId: element.actionId, value });
        edits.value = {};
        if (answer?.refused) {
            failure.value = answer.refused;
            placeErrors(answer.fields);
        } else if (answer?.closed) {
            emit("update:open", false);
        }
        await load();
    } catch (error) {
        failure.value = error instanceof Error ? error.message : "The app did not take that.";
    } finally {
        busy.value = "";
    }
}

/** A menu in a row of the form's actions: a value, and a press the app may redraw the form for. */
function choose(select: UiSelect, value: string): void {
    setValue(fieldKey(select.blockId, select.actionId), value);
    void press(select, value);
}

async function submit(): Promise<void> {
    if (!view.value || busy.value || offline.value) {
        return;
    }
    const missing = missingFields(view.value, values.value);
    if (missing.length > 0) {
        errors.value = Object.fromEntries(missing.map((field) => [field.key, "Needed before this can be sent."]));
        return;
    }
    busy.value = "submit";
    failure.value = "";
    errors.value = {};
    try {
        const answer = await call("submitForm", {});
        if (answer?.refused) {
            failure.value = answer.refused;
            placeErrors(answer.fields);
            return;
        }
        edits.value = {};
        if (answer?.done) {
            emit("update:open", false);
            if (answer.said?.length) {
                props.ctx.ui.toast(answer.said.join("\n"), { kind: "info" });
            }
            return;
        }
        // A second form (the poll's mixed visibility) is on the draft now.
        await load();
    } catch (error) {
        failure.value = error instanceof Error ? error.message : "The app did not take that.";
    } finally {
        busy.value = "";
    }
}

async function discard(): Promise<void> {
    if (busy.value) {
        return;
    }
    if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = undefined;
    }
    edits.value = {};
    try {
        await props.ctx.containers.remove(props.draftId);
        emit("update:open", false);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : "Could not throw that draft away.";
    }
}

/** Closing is keeping: what was typed is saved first, so reopening finds it. */
function keep(): void {
    if (saveTimer) {
        clearTimeout(saveTimer);
        void save();
    }
    emit("update:open", false);
}

function onOpen(open: boolean): void {
    if (!open) {
        keep();
    }
}
</script>

<template>
    <Dialog :open="open && !!view" @update:open="onOpen">
        <DialogContent class="flex max-h-[85vh] flex-col gap-4 sm:max-w-lg" data-testid="chat-command-form">
            <DialogHeader>
                <DialogTitle>{{ view?.title?.text || "Form" }}</DialogTitle>
                <DialogDescription>
                    <template v-if="command">{{ command }} · </template>Kept as a draft until you submit it.
                </DialogDescription>
            </DialogHeader>

            <form class="flex min-h-0 flex-col" @submit.prevent="submit">
                <ScrollArea class="min-h-0 flex-1 [&>[data-slot=scroll-area-viewport]]:max-h-[calc(85vh-12rem)]">
                    <!-- `pl-[3px]`: room for the outset focus ring, as in the other dialogs. -->
                    <div class="flex flex-col gap-3 pr-1 pl-[3px]" data-slot="command-form-fields">
                        <!-- What the assistant drafted that the form has no place for, in words: values
                             waiting for a field a button adds, and choices the form does not offer. -->
                        <div
                            v-if="waiting.length > 0 || refusedChoices.length > 0"
                            class="flex flex-col gap-1 rounded-md bg-muted/50 px-2.5 py-2 text-[0.8125rem] text-muted-foreground"
                            data-testid="command-form-unmatched"
                        >
                            <p v-if="waiting.length > 0">
                                Still to add: <span class="text-foreground">{{ waiting.join(", ") }}</span
                                >{{ addHint }}
                            </p>
                            <p v-for="(entry, index) in refusedChoices" :key="index">
                                “{{ entry.value }}” is not a choice{{ entry.label ? ` for ${entry.label}` : "" }}.
                            </p>
                        </div>

                        <template v-for="(block, index) in view?.blocks ?? []" :key="index">
                            <!-- A field. -->
                            <div
                                v-if="block.type === 'input'"
                                class="flex flex-col gap-1.5"
                                data-slot="command-form-field"
                            >
                                <Label v-if="block.label?.text" :for="`form-${keyOfInput(block)}`">
                                    {{ block.label.text
                                    }}<span v-if="!block.optional" class="text-muted-foreground"> *</span>
                                </Label>
                                <template v-if="block.element.type === 'plain_text_input'">
                                    <Textarea
                                        v-if="block.element.multiline"
                                        :id="`form-${keyOfInput(block)}`"
                                        :model-value="textOf(keyOfInput(block))"
                                        :placeholder="block.element.placeholder?.text"
                                        :aria-invalid="!!errors[keyOfInput(block)] || undefined"
                                        class="min-h-20 text-[0.875rem]"
                                        @update:model-value="setValue(keyOfInput(block), String($event))"
                                    />
                                    <Input
                                        v-else
                                        :id="`form-${keyOfInput(block)}`"
                                        :model-value="textOf(keyOfInput(block))"
                                        :placeholder="block.element.placeholder?.text"
                                        :aria-invalid="!!errors[keyOfInput(block)] || undefined"
                                        autocomplete="off"
                                        @update:model-value="setValue(keyOfInput(block), String($event))"
                                    />
                                </template>
                                <Select
                                    v-else-if="
                                        block.element.type === 'static_select' || block.element.type === 'radio_button'
                                    "
                                    :model-value="textOf(keyOfInput(block)) || undefined"
                                    @update:model-value="setValue(keyOfInput(block), String($event))"
                                >
                                    <SelectTrigger :id="`form-${keyOfInput(block)}`" class="w-full">
                                        <SelectValue :placeholder="block.element.placeholder?.text ?? 'Choose…'" />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem
                                            v-for="option in block.element.options"
                                            :key="option.value"
                                            :value="option.value"
                                            >{{ option.text.text }}</SelectItem
                                        >
                                    </SelectContent>
                                </Select>
                                <div
                                    v-else-if="
                                        block.element.type === 'checkbox' ||
                                        block.element.type === 'multi_static_select'
                                    "
                                    class="flex flex-col gap-1.5"
                                >
                                    <label
                                        v-for="option in block.element.options"
                                        :key="option.value"
                                        class="flex items-center gap-2 text-[0.875rem]"
                                    >
                                        <Checkbox
                                            :model-value="listOf(keyOfInput(block)).includes(option.value)"
                                            @update:model-value="
                                                toggle(keyOfInput(block), option.value, $event === true)
                                            "
                                        />
                                        {{ option.text.text }}
                                    </label>
                                </div>
                                <p
                                    v-else-if="block.element.type === 'unsupported'"
                                    class="text-[0.8125rem] text-muted-foreground italic"
                                >
                                    {{ block.element.text || block.element.kind }} — only in RocketChat
                                </p>
                                <p v-if="block.hint" class="text-[0.75rem] text-muted-foreground">
                                    {{ block.hint.text }}
                                </p>
                                <p v-if="errors[keyOfInput(block)]" class="text-[0.75rem] text-destructive">
                                    {{ errors[keyOfInput(block)] }}
                                </p>
                            </div>

                            <!-- A row of the form's own buttons and settings. -->
                            <div v-else-if="block.type === 'actions'" class="flex flex-wrap items-center gap-2">
                                <template v-for="(element, at) in block.elements" :key="at">
                                    <Select
                                        v-if="element.type === 'static_select'"
                                        :model-value="textOf(fieldKey(element.blockId, element.actionId)) || undefined"
                                        :disabled="!!busy || offline"
                                        @update:model-value="choose(element, String($event))"
                                    >
                                        <SelectTrigger size="sm" class="h-8 w-fit min-w-36 text-[0.8125rem]">
                                            <SelectValue :placeholder="element.placeholder?.text ?? 'Choose…'" />
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem
                                                v-for="option in element.options"
                                                :key="option.value"
                                                :value="option.value"
                                                >{{ option.text.text }}</SelectItem
                                            >
                                        </SelectContent>
                                    </Select>
                                    <BlockControl
                                        v-else
                                        :element="element"
                                        :pressing="busy"
                                        :still="offline"
                                        @press="press(element, $event)"
                                    />
                                </template>
                            </div>

                            <div v-else-if="block.type === 'section'" class="flex items-start gap-2 text-[0.875rem]">
                                <div class="min-w-0 flex-1">
                                    <template v-if="block.text">
                                        <MarkdownView
                                            v-if="block.text.type === 'mrkdwn'"
                                            :source="markdown(block.text)"
                                        />
                                        <p v-else class="whitespace-pre-wrap">{{ block.text.text }}</p>
                                    </template>
                                    <p v-for="(field, at) in block.fields" :key="at" class="whitespace-pre-wrap">
                                        {{ field.text }}
                                    </p>
                                </div>
                                <BlockControl
                                    v-if="block.accessory"
                                    :element="block.accessory"
                                    :pressing="busy"
                                    :still="offline"
                                    align="end"
                                    @press="press(block.accessory, $event)"
                                />
                            </div>

                            <p v-else-if="block.type === 'context'" class="text-[0.75rem] text-muted-foreground">
                                {{
                                    block.elements
                                        .map((element) => (element.type === "image" ? element.altText : element.text))
                                        .join(" · ")
                                }}
                            </p>

                            <hr v-else-if="block.type === 'divider'" class="border-border" />

                            <p
                                v-else-if="block.type === 'callout'"
                                class="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-[0.8125rem]"
                            >
                                <strong v-if="block.title">{{ block.title.text }} </strong>{{ block.text.text }}
                            </p>

                            <p v-else-if="block.type === 'image'" class="text-[0.8125rem] text-muted-foreground">
                                {{ block.title?.text || block.altText }}
                            </p>

                            <p
                                v-else-if="block.type === 'unsupported'"
                                class="text-[0.8125rem] text-muted-foreground italic"
                            >
                                {{ block.text || block.kind }} — only in RocketChat
                            </p>
                        </template>

                        <p v-if="failure" class="text-[0.8125rem] text-destructive" data-testid="command-form-failure">
                            {{ failure }}
                        </p>
                        <p v-if="offline" class="text-[0.8125rem] text-muted-foreground">
                            Submitting needs a connection. What you type is kept.
                        </p>
                    </div>
                </ScrollArea>
            </form>

            <DialogFooter class="gap-2 sm:justify-between">
                <Button
                    variant="ghost"
                    type="button"
                    :disabled="!!busy"
                    data-testid="command-form-discard"
                    @click="discard"
                >
                    Discard
                </Button>
                <div class="flex gap-2">
                    <Button variant="outline" type="button" data-testid="command-form-keep" @click="keep">
                        Keep as draft
                    </Button>
                    <Button
                        v-if="view?.submit"
                        type="button"
                        :disabled="!!busy || offline"
                        data-testid="command-form-submit"
                        @click="submit"
                    >
                        <Loader2 v-if="busy === 'submit'" class="size-4 animate-spin" />
                        {{ view.submit.text }}
                    </Button>
                </div>
            </DialogFooter>
        </DialogContent>
    </Dialog>
</template>
