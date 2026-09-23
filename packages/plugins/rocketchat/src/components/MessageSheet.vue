<script setup lang="ts">
import { BottomSheet } from "@note/ui/sheet";
import { iconSvg, type MenuItem } from "@note/editor-document";
import { computed, useTemplateRef, watchEffect } from "vue";

/**
 * A message's actions as a sheet from the bottom edge, which is what the long press opens on a phone.
 *
 * The **same `MenuItem[]`** the right-click menu is built from (`Conversation.openMessageMenu`), so
 * there is one list of what may be done to a message and two ways of drawing it. Anything added to
 * the menu is in here without being added twice, and — more to the point — cannot be added to one and
 * forgotten in the other, which is how the ⋯ button and the right-click menu drifted apart in every
 * chat client that has ever had both.
 *
 * Rows are 48px and full width because the thing choosing one is a thumb, and because a menu's
 * geometry — which is sized for a pointer landing on a 6px-tall line of text — is exactly what does
 * not work here.
 */
const props = defineProps<{ open: boolean; items: MenuItem[]; title: string }>();
const emit = defineEmits<{ "update:open": [boolean] }>();

/**
 * The icons are the editor menu's, drawn as DOM rather than as components: `MenuItem.icon` is one of
 * that set's names and `iconSvg` is what turns one into an `<svg>`. Mapping the names onto lucide
 * components instead would be a second table to keep in step, and the two sets are not the same.
 */
const icons = useTemplateRef<HTMLElement[]>("icons");
watchEffect(() => {
    const boxes = icons.value ?? [];
    props.items.forEach((item, index) => boxes[index]?.replaceChildren(iconSvg(item.icon)));
});

/** A section heading is a property of the item below it, and is drawn when it changes. */
const rows = computed(() =>
    props.items.map((item, index) => ({
        item,
        heading: item.section && item.section !== props.items[index - 1]?.section ? item.section : undefined
    }))
);

function choose(item: MenuItem): void {
    if (item.disabled) {
        return;
    }
    // Closed first: an action that opens something of its own — a thread, a discussion dialog — would
    // otherwise open it behind a sheet that is still holding the focus trap.
    emit("update:open", false);
    void item.run();
}
</script>

<template>
    <BottomSheet :open="open" :title="title" @update:open="emit('update:open', $event)">
        <div class="flex flex-col pb-2" role="menu">
            <template v-for="(row, index) in rows" :key="index">
                <p v-if="row.heading" class="px-4 pt-3 pb-1 text-xs font-medium text-muted-foreground">
                    {{ row.heading }}
                </p>
                <button
                    type="button"
                    role="menuitem"
                    class="flex h-12 w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-4 text-left text-[0.9375rem] text-popover-foreground active:bg-accent disabled:cursor-default disabled:opacity-45"
                    :disabled="row.item.disabled"
                    @click="choose(row.item)"
                >
                    <span
                        ref="icons"
                        class="flex size-5 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-5"
                        aria-hidden="true"
                    />
                    <span class="min-w-0 flex-1 truncate">{{ row.item.label }}</span>
                    <span v-if="row.item.checked" class="text-primary" aria-hidden="true">✓</span>
                </button>
            </template>
        </div>
    </BottomSheet>
</template>
