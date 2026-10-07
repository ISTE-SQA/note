<script setup lang="ts">
import { ScrollArea } from "@note/ui/scroll-area";
import { cn } from "@note/ui/lib/utils";
import { noClickThrough } from "@note/ui/lib/click-through";
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from "reka-ui";
import type { HTMLAttributes } from "vue";

/**
 * A panel that rises from the bottom edge — what a phone shows instead of a menu at the pointer.
 *
 * ### Why this and not `DialogContent`
 *
 * `components/ui/dialog` is shadcn's, which means it is CLI-owned output we may not hand-edit
 * (CLAUDE.md §3) and it hard-codes the one thing that has to change: `top-1/2 left-1/2` with a
 * `-translate-1/2`, a box centred in the window. A sheet is anchored to an edge, is full width, and
 * rounds only its top two corners. So this is a component of ours built on the same reka primitives,
 * which is the documented route when a primitive needs project-specific behaviour.
 *
 * ### Why a dialog at all
 *
 * Everything that is fiddly about a surface over the page is already in `DialogRoot`: the focus trap,
 * Escape, the click outside, `aria-modal`, and restoring focus to whatever opened it. A hand-rolled
 * panel gets all of that wrong in the same order every time. It also portals — and `ContainerHost`
 * points reka's `teleportTo` at the plugin's own mount element (ADR 0004), so a sheet opened from
 * inside a plugin lands inside that plugin's shadow root and the adopted stylesheet reaches it.
 *
 * ### The parts that are about a finger
 *
 * The grab handle at the top is the one piece of the shape that says "this came from the bottom edge
 * and goes back there", which a panel that merely appeared does not. The panel moves as Android's
 * do — up to grow, down to settle or go — and that is `@note/ui/lib/sheet-drag`, installed once by the
 * shell for this and for the menus that become panels on a phone.
 *
 * ### Which bottom edge
 *
 * `--sheet-inset-bottom` is how far up from the window's bottom the sheet and its dimming stop.
 * Unset — the shell's own sheets — it is zero and both reach the glass.
 *
 * A sheet opened **inside a plugin** cannot: `ContainerHost` wraps every plugin in `isolate`, so a
 * plugin's layering stays inside the plugin and the phone's bottom bar is painted over anything it
 * puts on screen, `position: fixed` and `z-50` included. The last action of a menu was underneath the
 * bar and unreachable. So the host sets this to the bar's height, and the whole modal surface — dim
 * and panel together — sits on top of the bar rather than half behind it. The rule lives there,
 * beside the isolation that causes it.
 *
 * The padding then makes up only what the lift has not already cleared, so a phone with a home
 * indicator does not get the safe area twice.
 *
 * The body scrolls and the sheet shows at most 70% of the screen, because a sheet that covers the
 * screen is a page and the point of one is that what it was opened from stays visible behind it. It
 * is laid out taller than that, up to nearly the whole screen, and pushed down (`base.css`), so that
 * pulling it up only moves it. The cap is on the
 * `ScrollArea`'s **viewport** and not on this box: a `100%` height resolves against nothing inside an
 * ancestor that only has a `max-height`, so a `ScrollArea` under one silently takes its content's
 * height and neither scrolls nor draws a bar. That is the house pattern — see `ContainerQuickPick`.
 * The cap is `--note-sheet-body`, from `base.css`.
 */
defineProps<{
    open: boolean;
    /** Named for a screen reader, which announces the sheet as it traps focus. Drawn only if `showTitle`. */
    title: string;
    description?: string;
    showTitle?: boolean;
    /**
     * A screen's worth of choosing rather than a menu's: as tall as the screen allows, open at that
     * height rather than at its peek, and **without the body's `ScrollArea`** — the slot is a flex
     * column the content fills and scrolls itself. For a list that is the whole point of the sheet, a
     * picker the size of the sidebar's tree; with a scroller of the sheet's around one of its own, the
     * list was capped at a menu's height inside a sheet with empty space below it, and a finger could
     * land in either of the two scrollers.
     */
    full?: boolean;
    class?: HTMLAttributes["class"];
}>();

const emit = defineEmits<{ "update:open": [boolean] }>();
</script>

<template>
    <DialogRoot :open="open" @update:open="emit('update:open', $event)">
        <DialogPortal>
            <DialogOverlay
                class="fixed inset-x-0 top-0 bottom-[var(--sheet-inset-bottom,0px)] z-50 bg-black/50 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
            />
            <DialogContent
                data-slot="bottom-sheet"
                :data-sheet-full="full || undefined"
                @pointer-down-outside="noClickThrough"
                :class="
                    cn(
                        'fixed inset-x-0 bottom-[var(--sheet-inset-bottom,0px)] z-50 flex flex-col rounded-t-xl border-t border-border bg-popover pb-[max(0px,calc(env(safe-area-inset-bottom)-var(--sheet-inset-bottom,0px)))] text-popover-foreground shadow-[0_-8px_30px_rgba(0,0,0,0.28)] duration-200 data-[state=closed]:animate-out data-[state=closed]:slide-out-to-bottom data-[state=open]:animate-in data-[state=open]:slide-in-from-bottom',
                        $props.class
                    )
                "
            >
                <div class="flex shrink-0 justify-center pt-2 pb-1" aria-hidden="true">
                    <span class="h-1 w-9 rounded-full bg-muted-foreground/40" />
                </div>
                <DialogTitle
                    :class="
                        showTitle
                            ? 'shrink-0 truncate px-4 pt-1 pb-2 text-sm font-medium text-muted-foreground'
                            : 'sr-only'
                    "
                >
                    {{ title }}
                </DialogTitle>
                <DialogDescription v-if="description" class="sr-only">{{ description }}</DialogDescription>
                <div v-if="full" class="flex min-h-0 flex-1 flex-col">
                    <slot />
                </div>
                <ScrollArea
                    v-else
                    class="min-h-0 flex-1 [&>[data-slot=scroll-area-viewport]]:max-h-[var(--note-sheet-body)]"
                >
                    <slot />
                </ScrollArea>
            </DialogContent>
        </DialogPortal>
    </DialogRoot>
</template>
