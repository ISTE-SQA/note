<script setup lang="ts">
import KeyboardEmbedPanel from "@/components/mobile/KeyboardEmbedPanel.vue";
import KeyboardEmojiPanel from "@/components/mobile/KeyboardEmojiPanel.vue";
import KeyboardMentionPanel from "@/components/mobile/KeyboardMentionPanel.vue";
import KeyboardTablePanel from "@/components/mobile/KeyboardTablePanel.vue";
import KeyboardTimePanel from "@/components/mobile/KeyboardTimePanel.vue";
import {
    backToKeyboard,
    closePanel,
    keyboardBarShown,
    keyboardPanel,
    keyboardTarget,
    openPanel,
    panelHeight,
    panelPull,
    type KeyboardPanel
} from "@/state/keyboard";
import type { KeyboardFormats, KeyboardTool, LineBlock } from "@note/editor-document/keyboard";
import { ScrollArea, ScrollBar } from "@note/ui/scroll-area";
import { cn } from "@note/ui/lib/utils";
import {
    AtSign,
    Bold,
    ChevronLeft,
    Clock,
    Code,
    Heading1,
    Heading2,
    Heading3,
    IndentDecrease,
    IndentIncrease,
    Italic,
    Keyboard,
    Link,
    List,
    ListOrdered,
    ListTodo,
    Minus,
    Paperclip,
    Smile,
    SquareCode,
    SquarePlus,
    Strikethrough,
    Table,
    TextQuote,
    Type
} from "@lucide/vue";
import { computed, onBeforeUnmount, ref, useTemplateRef, watch, type Component } from "vue";

/**
 * **The bar above the phone's keyboard**: what the slash menu offers, as buttons a thumb can reach.
 *
 * It stands where the bottom bar stood — that one goes while the keyboard is up (`state/keyboard.ts`)
 * — and works on whichever editor offered itself last (`keyboard-tools.ts` in the editor package).
 * Three kinds of button, decided with the user on 2026-10-01:
 *
 * - **Formatting changes the bar, not the screen.** Its buttons replace the tools in the bar, the
 *   keyboard stays up, and a chevron brings the tools back — headings and lists are things you set
 *   between words, not something worth putting the keyboard away for.
 * - **Emoji, @, embed, a table's size and the timestamp open a panel in the keyboard's place**, drawn
 *   as a bottom sheet. The keyboard is put away and the panel takes exactly its height, so the text
 *   does not move. Like the keyboard, it stays while the page above is used: a tap in the text moves
 *   the caret and no keyboard comes up over the panel (`quiet`, 2026-10-02). The keyboard button at
 *   the bar's right end brings the keyboard back, as does the panel's own button again; the handle
 *   closes it, and the page grows into the room as it is pulled down.
 * - **The rest act at once**: a file from the system's chooser.
 *
 * Every press is kept from taking the focus (`mousedown.prevent`): a button that took it would put
 * the keyboard away under the finger that was about to use it.
 */

interface ToolButton {
    tool: KeyboardTool;
    label: string;
    icon: Component;
    panel?: KeyboardPanel;
}

const TOOLS: ToolButton[] = [
    { tool: "format", label: "Formatting", icon: Type },
    { tool: "emoji", label: "Emoji", icon: Smile, panel: "emoji" },
    { tool: "mention", label: "Mention someone", icon: AtSign, panel: "mention" },
    { tool: "embed", label: "Embed or reference a container", icon: SquarePlus, panel: "embed" },
    { tool: "table", label: "Table", icon: Table, panel: "table" },
    { tool: "attach", label: "Attach a file or photo", icon: Paperclip },
    { tool: "time", label: "Timestamp", icon: Clock, panel: "time" }
];

interface FormatButton {
    label: string;
    icon: Component;
    run: () => void;
    active?: (formats: KeyboardFormats) => boolean;
}

const target = keyboardTarget;

function block(kind: LineBlock, label: string, icon: Component): FormatButton {
    return { label, icon, run: () => target.value?.block(kind), active: (formats) => formats.block === kind };
}

const FORMATS: FormatButton[] = [
    {
        label: "Bold",
        icon: Bold,
        run: () => target.value?.inline("strong"),
        active: (f) => f.inline.includes("strong")
    },
    {
        label: "Italic",
        icon: Italic,
        run: () => target.value?.inline("emphasis"),
        active: (f) => f.inline.includes("emphasis")
    },
    {
        label: "Strikethrough",
        icon: Strikethrough,
        run: () => target.value?.inline("strikethrough"),
        active: (f) => f.inline.includes("strikethrough")
    },
    {
        label: "Inline code",
        icon: Code,
        run: () => target.value?.inline("code"),
        active: (f) => f.inline.includes("code")
    },
    { label: "Link", icon: Link, run: () => target.value?.link() },
    block("h1", "Heading 1", Heading1),
    block("h2", "Heading 2", Heading2),
    block("h3", "Heading 3", Heading3),
    block("bullet", "Bulleted list", List),
    block("ordered", "Numbered list", ListOrdered),
    block("task", "Task list", ListTodo),
    { label: "Indent", icon: IndentIncrease, run: () => target.value?.indent() },
    { label: "Outdent", icon: IndentDecrease, run: () => target.value?.outdent() },
    block("quote", "Quote", TextQuote),
    { label: "Code block", icon: SquareCode, run: () => target.value?.codeBlock() },
    { label: "Divider", icon: Minus, run: () => target.value?.divider() }
];

const tools = computed(() => TOOLS.filter((button) => target.value?.tools.includes(button.tool)));

/** Which set the bar is showing. Back to the tools whenever the bar goes, or another editor offers itself. */
const rail = ref<"tools" | "format">("tools");
watch([keyboardBarShown, target], () => {
    rail.value = "tools";
});

/** What the caret is in, re-read on every change while the formatting buttons are up. */
const formats = ref<KeyboardFormats>({ inline: [], block: undefined });
watch(
    [rail, target],
    ([shown, editor], _, onCleanup) => {
        if (shown !== "format" || !editor) {
            return;
        }
        const read = (): void => {
            formats.value = editor.formats();
        };
        read();
        onCleanup(editor.subscribe(read));
    },
    { immediate: true }
);

function press(button: ToolButton): void {
    const editor = target.value;
    if (!editor) {
        return;
    }
    if (button.panel) {
        if (keyboardPanel.value === button.panel) {
            backToKeyboard();
        } else {
            openPanel(button.panel);
        }
        return;
    }
    switch (button.tool) {
        case "format":
            rail.value = "format";
            return;
        case "attach":
            editor.attach();
            return;
        default:
            return;
    }
}

/**
 * A table, an embed and a timestamp are one thing each, so picking one goes back to typing after it.
 * The editor focusing itself used to be what did that, and it no longer can: with a panel up the
 * editor is quiet (`state/keyboard.ts`), and a focus there asks for no keyboard. Emoji and mentions
 * come in runs, and leave the panel up.
 */
function thenType(run: () => void): void {
    run();
    backToKeyboard();
}

/**
 * **The handle closes the panel**, the way a bottom sheet anywhere else in the product goes: dragged
 * down past a third of the panel or flung, or tapped. Anything less springs back. Closing leaves the
 * keyboard down — the person is done writing — and the bottom bar comes back.
 *
 * The drag is `panelPull`, not a transform on this element alone: the page's bottom is the panel's
 * top less the pull (`MobileShell`), so the page grows into what the sheet uncovers, frame by frame,
 * and the settle after the release moves both the same way.
 */
const sheet = useTemplateRef<HTMLElement>("sheet");
let drag: { id: number; downY: number; startY: number; lastY: number; lastAt: number; speed: number } | undefined;
let settling = 0;

function settle(to: number, duration: number, done?: () => void): void {
    cancelAnimationFrame(settling);
    const from = panelPull.value;
    const started = performance.now();
    const step = (now: number): void => {
        const progress = Math.min(1, (now - started) / duration);
        panelPull.value = from + (to - from) * (1 - (1 - progress) ** 3);
        if (progress < 1) {
            settling = requestAnimationFrame(step);
        } else {
            settling = 0;
            done?.();
        }
    };
    settling = requestAnimationFrame(step);
}

function grab(event: PointerEvent): void {
    cancelAnimationFrame(settling);
    drag = {
        id: event.pointerId,
        downY: event.clientY,
        startY: event.clientY - panelPull.value,
        lastY: event.clientY,
        lastAt: event.timeStamp,
        speed: 0
    };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}

function pull(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.id) {
        return;
    }
    const elapsed = Math.max(1, event.timeStamp - drag.lastAt);
    drag.speed = (event.clientY - drag.lastY) / elapsed;
    drag.lastY = event.clientY;
    drag.lastAt = event.timeStamp;
    const height = sheet.value?.offsetHeight ?? 0;
    panelPull.value = Math.min(height, Math.max(0, event.clientY - drag.startY));
}

function release(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.id) {
        return;
    }
    const moved = panelPull.value;
    const tapped = Math.abs(event.clientY - drag.downY) < 6;
    const fling = drag.speed > 0.5;
    drag = undefined;
    const height = sheet.value?.offsetHeight ?? 0;
    if (tapped) {
        closePanel();
        return;
    }
    if (fling || moved > height / 3) {
        settle(height, 160, closePanel);
        return;
    }
    settle(0, 200);
}

onBeforeUnmount(() => cancelAnimationFrame(settling));

/** Each button keeps the bar's whole height to be pressed in; what is drawn is a circle inside it. */
const BUTTON = cn(
    "group flex size-11 shrink-0 items-center justify-center text-muted-foreground outline-none",
    "[-webkit-tap-highlight-color:transparent] focus-visible:[&>span]:ring-3 focus-visible:[&>span]:ring-ring/50"
);
const ICON =
    "flex size-9 items-center justify-center rounded-full transition-colors group-active:bg-accent [&>svg]:size-5";
const PRESSED = "bg-brand/15 text-brand dark:bg-brand/25";
</script>

<template>
    <!--
        A plain bar while the keyboard is up. With a panel standing in for the keyboard it is drawn as
        the product's bottom sheet — rounded top, a handle, a shadow over the page rather than a dim —
        with the tools inside it, so it reads as something that closes the way a sheet does.
    -->
    <div
        v-if="keyboardBarShown && target"
        ref="sheet"
        :class="
            cn(
                'absolute inset-x-0 bottom-0 z-20 flex flex-col',
                keyboardPanel
                    ? 'rounded-t-xl border-t bg-popover text-popover-foreground shadow-[0_-4px_16px_rgba(0,0,0,0.1)] dark:shadow-[0_-4px_16px_rgba(0,0,0,0.4)]'
                    : 'bg-background'
            )
        "
        :style="keyboardPanel && panelPull > 0 ? { transform: `translateY(${panelPull}px)` } : undefined"
        data-testid="mobile-keyboard-bar"
        :data-rail="rail"
        :data-panel="keyboardPanel"
    >
        <div
            v-if="keyboardPanel"
            class="flex h-(--mobile-sheet-handle) shrink-0 touch-none justify-center pt-2"
            role="button"
            aria-label="Close"
            data-testid="keyboard-panel-handle"
            @mousedown.prevent
            @pointerdown="grab"
            @pointermove="pull"
            @pointerup="release"
            @pointercancel="release"
        >
            <span class="h-1 w-9 rounded-full bg-muted-foreground/40" aria-hidden="true" />
        </div>
        <div
            :class="cn('flex h-(--mobile-tools) shrink-0 items-center px-1', !keyboardPanel && 'border-t')"
            role="toolbar"
            :aria-label="rail === 'format' ? 'Formatting' : 'Writing tools'"
            @mousedown.prevent
        >
            <template v-if="rail === 'tools'">
                <button
                    v-for="button in tools"
                    :key="button.tool"
                    type="button"
                    tabindex="-1"
                    :class="BUTTON"
                    :aria-label="button.label"
                    :aria-pressed="button.panel ? keyboardPanel === button.panel : undefined"
                    :data-testid="`keyboard-tool-${button.tool}`"
                    @click="press(button)"
                >
                    <span :class="cn(ICON, button.panel && keyboardPanel === button.panel && PRESSED)">
                        <component :is="button.icon" />
                    </span>
                </button>
            </template>
            <template v-else>
                <button
                    type="button"
                    tabindex="-1"
                    :class="BUTTON"
                    aria-label="Back to the tools"
                    data-testid="keyboard-format-back"
                    @click="rail = 'tools'"
                >
                    <span :class="ICON"><ChevronLeft /></span>
                </button>
                <ScrollArea class="min-w-0 flex-1" data-slot="keyboard-format-scroll">
                    <div class="flex items-center pr-1">
                        <button
                            v-for="button in FORMATS"
                            :key="button.label"
                            type="button"
                            tabindex="-1"
                            :class="BUTTON"
                            :aria-label="button.label"
                            :aria-pressed="button.active ? button.active(formats) : undefined"
                            :data-testid="`keyboard-format-${button.label.toLowerCase().replace(/ /g, '-')}`"
                            @click="button.run()"
                        >
                            <span :class="cn(ICON, button.active?.(formats) && PRESSED)">
                                <component :is="button.icon" />
                            </span>
                        </button>
                    </div>
                    <ScrollBar orientation="horizontal" />
                </ScrollArea>
            </template>
            <!--
                The way back to typing, in the same place whatever the bar is showing: lit while the
                keyboard is what is up, and a press with a panel open puts the panel away for it.
            -->
            <button
                type="button"
                tabindex="-1"
                :class="cn(BUTTON, 'ml-auto')"
                aria-label="Keyboard"
                :aria-pressed="!keyboardPanel"
                data-testid="keyboard-tool-keyboard"
                @click="keyboardPanel && backToKeyboard()"
            >
                <span :class="cn(ICON, !keyboardPanel && PRESSED)"><Keyboard /></span>
            </button>
        </div>
        <div
            v-if="keyboardPanel"
            class="flex min-h-0 flex-col border-t"
            :style="{ height: `${panelHeight}px` }"
            data-testid="keyboard-panel"
        >
            <KeyboardEmojiPanel v-if="keyboardPanel === 'emoji'" @pick="(name) => target?.emoji(name)" />
            <KeyboardMentionPanel
                v-else-if="keyboardPanel === 'mention'"
                @pick="(username) => target?.mention(username)"
            />
            <KeyboardTablePanel
                v-else-if="keyboardPanel === 'table'"
                @pick="(rows, columns) => thenType(() => target?.table({ rows, columns }))"
            />
            <KeyboardTimePanel
                v-else-if="keyboardPanel === 'time'"
                @pick="(time, format) => thenType(() => target?.timestamp(time, format))"
            />
            <KeyboardEmbedPanel
                v-else
                @pick="(containerId, mode) => thenType(() => target?.embed(containerId, mode))"
            />
        </div>
    </div>
</template>
