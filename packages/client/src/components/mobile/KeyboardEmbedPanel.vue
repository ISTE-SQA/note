<script setup lang="ts">
import ContainerQuickPick from "@/components/ContainerQuickPick.vue";
import { cn } from "@note/ui/lib/utils";
import { ref } from "vue";

/**
 * Embedding a container from the keyboard's place (`MobileKeyboardBar.vue`): the shell's own picker —
 * the tree to walk while the field is empty, a search once something is typed — and, at the foot of
 * the panel, whether what is picked goes in **as an embed or as a reference**.
 *
 * One panel for both, rather than the slash menu's `/embed` and `/reference`: the question "which
 * container" is the same, and the difference is one switch (decided with the user, 2026-10-01).
 * Writing it is the editor's (`insert` on the host's commands), which knows whether an embed would put
 * a page inside itself and quietly makes it a reference when it would.
 */

const emit = defineEmits<{ pick: [containerId: string, mode: "embed" | "link"] }>();

const mode = ref<"embed" | "link">("embed");

const SEGMENT =
    "flex-1 rounded-md px-3 py-1.5 text-[0.8125rem] font-medium outline-none [-webkit-tap-highlight-color:transparent]";
</script>

<template>
    <div class="flex min-h-0 flex-1 flex-col" data-testid="keyboard-embed-panel">
        <ContainerQuickPick
            variant="fill"
            :placeholder="mode === 'embed' ? 'Embed a container' : 'Reference a container'"
            @pick="(containerId) => emit('pick', containerId, mode)"
        />
        <div
            class="flex shrink-0 items-center gap-1 border-t p-1.5"
            role="radiogroup"
            aria-label="Insert as"
            @mousedown.prevent
        >
            <button
                type="button"
                role="radio"
                :aria-checked="mode === 'embed'"
                :class="cn(SEGMENT, mode === 'embed' ? 'bg-accent text-foreground' : 'text-muted-foreground')"
                data-testid="keyboard-embed-mode-embed"
                @click="mode = 'embed'"
            >
                Embed
            </button>
            <button
                type="button"
                role="radio"
                :aria-checked="mode === 'link'"
                :class="cn(SEGMENT, mode === 'link' ? 'bg-accent text-foreground' : 'text-muted-foreground')"
                data-testid="keyboard-embed-mode-link"
                @click="mode = 'link'"
            >
                Reference
            </button>
        </div>
    </div>
</template>
