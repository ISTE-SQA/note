<script setup lang="ts">
import KeyboardEmbedPanel from "@/components/mobile/KeyboardEmbedPanel.vue";
import KeyboardEmojiPanel from "@/components/mobile/KeyboardEmojiPanel.vue";
import {
    backToKeyboard,
    keyboardBarShown,
    keyboardPanel,
    keyboardTarget,
    openPanel,
    panelHeight,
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
import { computed, ref, watch, type Component } from "vue";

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
 * - **Emoji and embed open a panel in the keyboard's place.** The keyboard is put away and the panel
 *   takes exactly its height, so the text does not move; the same button, now a keyboard, brings the
 *   keyboard back, as does a tap in the text.
 * - **The rest act at once**: a table, a file from the system's chooser, a timestamp, an `@`.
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
    { tool: "mention", label: "Mention someone", icon: AtSign },
    { tool: "embed", label: "Embed or reference a container", icon: SquarePlus, panel: "embed" },
    { tool: "table", label: "Table", icon: Table },
    { tool: "attach", label: "Attach a file or photo", icon: Paperclip },
    { tool: "time", label: "Timestamp", icon: Clock }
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
        case "mention":
            editor.mention();
            return;
        case "table":
            editor.table();
            return;
        case "attach":
            editor.attach();
            return;
        case "time":
            editor.time();
            return;
        default:
            return;
    }
}

const BUTTON = cn(
    "flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none",
    "[-webkit-tap-highlight-color:transparent] active:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50",
    "[&>svg]:size-5"
);
const PRESSED = "bg-accent text-foreground";
</script>

<template>
    <div
        v-if="keyboardBarShown && target"
        class="absolute inset-x-0 bottom-0 z-20 flex flex-col bg-background"
        data-testid="mobile-keyboard-bar"
        :data-rail="rail"
        :data-panel="keyboardPanel"
    >
        <div
            class="flex h-(--mobile-tools) shrink-0 items-center border-t px-1"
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
                    :class="cn(BUTTON, keyboardPanel === button.panel && button.panel && PRESSED)"
                    :aria-label="keyboardPanel === button.panel && button.panel ? 'Back to the keyboard' : button.label"
                    :aria-pressed="button.panel ? keyboardPanel === button.panel : undefined"
                    :data-testid="`keyboard-tool-${button.tool}`"
                    @click="press(button)"
                >
                    <Keyboard v-if="button.panel && keyboardPanel === button.panel" />
                    <component :is="button.icon" v-else />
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
                    <ChevronLeft />
                </button>
                <ScrollArea class="min-w-0 flex-1" data-slot="keyboard-format-scroll">
                    <div class="flex items-center gap-0.5 pr-1">
                        <button
                            v-for="button in FORMATS"
                            :key="button.label"
                            type="button"
                            tabindex="-1"
                            :class="cn(BUTTON, button.active?.(formats) && PRESSED)"
                            :aria-label="button.label"
                            :aria-pressed="button.active ? button.active(formats) : undefined"
                            :data-testid="`keyboard-format-${button.label.toLowerCase().replace(/ /g, '-')}`"
                            @click="button.run()"
                        >
                            <component :is="button.icon" />
                        </button>
                    </div>
                    <ScrollBar orientation="horizontal" />
                </ScrollArea>
            </template>
        </div>
        <div
            v-if="keyboardPanel"
            class="flex min-h-0 flex-col border-t"
            :style="{ height: `${panelHeight}px` }"
            data-testid="keyboard-panel"
        >
            <KeyboardEmojiPanel v-if="keyboardPanel === 'emoji'" @pick="(name) => target?.emoji(name)" />
            <KeyboardEmbedPanel v-else @pick="(containerId, mode) => target?.embed(containerId, mode)" />
        </div>
    </div>
</template>
