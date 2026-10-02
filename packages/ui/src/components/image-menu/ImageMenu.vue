<script setup lang="ts">
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@note/ui/context-menu";
import { copyImage } from "@note/ui/lib/clipboard";
import { cn } from "@note/ui/lib/utils";
import { Copy } from "@lucide/vue";

/**
 * **A picture's own menu**: right-click on a desktop, a long press on a phone, and "Copy image" on it.
 *
 * Around the `<img>` in the slot, which is what is copied. The platforms this runs on do not offer one
 * themselves — Electron draws no context menu and Android's WebView nothing on a long press — so a
 * picture open in the viewer or in its own tab could be looked at and not taken anywhere (2026-10-02).
 * Copying is the whole menu for now; it says how it went (`copied`) and the host says it out loud,
 * because the shell and a plugin have different toasts.
 */

/**
 * `disabled`: the slot is drawn as it is, with no menu — a thumbnail in a page, whose press is the
 * page's. `contentClass` is for a host drawn above the menus' own layer — the full-window viewer is.
 */
defineProps<{ disabled?: boolean; contentClass?: string }>();

const emit = defineEmits<{ copied: [ok: boolean] }>();

let image: HTMLImageElement | null = null;

/** The picture the menu was opened on — the slot may hold more than the `<img>` itself. */
function remember(event: Event): void {
    const target = event.target instanceof Element ? event.target : null;
    image = target instanceof HTMLImageElement ? target : (target?.querySelector("img") ?? null);
}

async function copy(): Promise<void> {
    emit("copied", image ? await copyImage(image) : false);
}
</script>

<template>
    <ContextMenu>
        <ContextMenuTrigger as-child :disabled="disabled" @contextmenu.capture="remember">
            <slot />
        </ContextMenuTrigger>
        <ContextMenuContent :class="cn('note-phone-sheet w-48', contentClass)" data-testid="image-menu">
            <ContextMenuItem data-testid="image-menu-copy" @select="copy">
                <Copy class="size-4" />
                Copy image
            </ContextMenuItem>
        </ContextMenuContent>
    </ContextMenu>
</template>
