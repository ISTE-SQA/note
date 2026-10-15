<script setup lang="ts">
import { Button } from "@note/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@note/ui/dropdown-menu";
import { ChevronDown, ImageOff, Loader2, MoreHorizontal } from "@lucide/vue";
import { computed } from "vue";
import { pressKey, type UiButton, type UiElement, type UiSelect } from "../lib/uikit";

/**
 * One thing an app put in a message that can be pressed or chosen from — a button, a `…` menu, a
 * select — or the honest stand-in for one this client does not draw (ADR 0230).
 *
 * The press itself is the parent's (`MessageBlocks`), which owns the one-at-a-time guard and the RPC:
 * this draws, and says what was pressed.
 */
const props = defineProps<{
    element: UiElement;
    /** The control waiting on its app, by `pressKey`, or empty. Everything is still while one waits. */
    pressing: string;
    /** Drawn where nothing can be pressed. */
    still?: boolean;
    /** Which side a menu opens towards: an accessory sits at the right edge, a row of actions at the left. */
    align?: "start" | "end";
}>();

const emit = defineEmits<{ press: [value: string | undefined] }>();

/** Whether there is an app to tell. An element with no `appId` or `actionId` is drawn and inert. */
const live = computed(
    () =>
        !props.still &&
        props.pressing === "" &&
        "appId" in props.element &&
        Boolean(props.element.appId && props.element.actionId)
);

function variant(button: UiButton): "default" | "destructive" | "outline" {
    if (button.style === "primary") {
        return "default";
    }
    return button.style === "danger" ? "destructive" : "outline";
}

/** What a select shows on its face: the choice made, else its placeholder. */
function selectLabel(select: UiSelect): string {
    const chosen = select.options.find((option) => option.value === select.initialValue);
    return chosen?.text.text ?? select.placeholder?.text ?? "Choose…";
}
</script>

<template>
    <!-- A link button opens its page whether or not there is an app to tell, which is what it is for. -->
    <Button
        v-if="element.type === 'button'"
        :variant="variant(element)"
        size="sm"
        :as="element.url ? 'a' : 'button'"
        :type="element.url ? undefined : 'button'"
        :href="element.url"
        :target="element.url ? '_blank' : undefined"
        :rel="element.url ? 'noopener noreferrer' : undefined"
        :disabled="!element.url && !live"
        :data-action="element.actionId"
        @click="live && emit('press', element.value)"
    >
        <Loader2 v-if="pressing === pressKey(element, element.value)" class="animate-spin" aria-hidden="true" />
        {{ element.text.text }}
    </Button>

    <DropdownMenu v-else-if="element.type === 'overflow' || element.type === 'static_select'">
        <DropdownMenuTrigger as-child :disabled="!live">
            <Button
                v-if="element.type === 'overflow'"
                variant="ghost"
                size="icon-sm"
                type="button"
                aria-label="More"
                :data-action="element.actionId"
            >
                <Loader2 v-if="pressing.startsWith(pressKey(element, ''))" class="animate-spin" aria-hidden="true" />
                <MoreHorizontal v-else aria-hidden="true" />
            </Button>
            <Button v-else variant="outline" size="sm" type="button" :data-action="element.actionId">
                {{ selectLabel(element) }}
                <Loader2 v-if="pressing.startsWith(pressKey(element, ''))" class="animate-spin" aria-hidden="true" />
                <ChevronDown v-else aria-hidden="true" />
            </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent :align="align ?? 'start'">
            <DropdownMenuItem
                v-for="option in element.options"
                :key="option.value"
                @select="emit('press', option.value)"
            >
                {{ option.text.text }}
            </DropdownMenuItem>
        </DropdownMenuContent>
    </DropdownMenu>

    <!-- Not loaded: plugin code may fetch pictures from this origin only (D4). -->
    <span
        v-else-if="element.type === 'image'"
        class="inline-flex items-center gap-1 text-[0.75rem] text-muted-foreground"
    >
        <ImageOff class="size-3" aria-hidden="true" />{{ element.altText || "A picture" }}
    </span>

    <span v-else class="text-[0.75rem] text-muted-foreground italic" data-block="unsupported">
        {{ element.text || "A control" }} — only in RocketChat
    </span>
</template>
