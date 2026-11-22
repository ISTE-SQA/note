/**
 * The shell's UI surface for plugins (`ctx.ui`): toasts, confirmations, pickers, icons, drags, tooltips
 * and embeds — one object every plugin shares.
 *
 * Embedding is the part that cannot live here. Mounting an embed draws `EmbeddedContainer`, a
 * component, and the component tree imports the plugin registry, so the registry importing it back was
 * an import cycle. The mounter is provided by the shell at startup instead ({@link provideEmbedder}).
 */
import { openContainer } from "@/components/search/navigate";
import { containerIcon, ensureIcons, resolveIcon } from "@/components/sidebar/icons";
import { requestConfirmation } from "@/state/confirm";
import { activeDrag, endDrag } from "@/state/drag";
import { requestIcon } from "@/state/icon-picker";
import { openContainerIds } from "@/state/layout";
import { previewImages } from "@/state/lightbox";
import { requestContainer } from "@/state/picker";
import { reserveSpace } from "@/state/reserved";
import { attachTooltip } from "@/state/tooltip";
import type { UiApi } from "@note/plugin-api";
import { computed } from "vue";
import { toast } from "vue-sonner";

/**
 * The shell's embed mounter (`components/plugin/embed.ts`), as `main.ts` provided it — before the app
 * mounts and so before any plugin is loaded or any core view drawn, which are the only callers.
 */
let embedder: UiApi["embed"] | undefined;

/** Installs the mounter behind `ui.embed`. Called once, by `main.ts`, before the app is mounted. */
export function provideEmbedder(mount: UiApi["embed"]): void {
    embedder = mount;
}

/** `ui.embed`: hands the call to the mounter {@link provideEmbedder} installed. */
function embed(...args: Parameters<UiApi["embed"]>): ReturnType<UiApi["embed"]> {
    if (!embedder) {
        return Promise.reject(new Error("The shell has not provided an embed mounter"));
    }
    return embedder(...args);
}

/** The shell's UI surface, shared by every plugin; `createPluginContext` overrides the per-plugin parts. */
export const ui: UiApi = {
    toast(message, options) {
        const detail = options?.description ? { description: options.description } : undefined;
        switch (options?.kind) {
            case "success":
                toast.success(message, detail);
                break;
            case "warning":
                toast.warning(message, detail);
                break;
            case "error":
                toast.error(message, detail);
                break;
            default:
                toast.info(message, detail);
        }
    },
    confirm: (question, options) => requestConfirmation(question, options),
    open(containerId, openOptions) {
        // The shell's one door (§6.3), and a **temporary** tab unless the caller says otherwise
        // (ADR 0028): a click on something inside a page is a glance, as a single click in the sidebar
        // is, and the next one replaces it rather than piling up beside it.
        //
        // And captured unless the caller says otherwise (ADR 0028): a chip, an embed, a citation, a
        // "go to what this came from" are navigation, and navigation lands where a person can act.
        void openContainer(containerId, {
            exact: openOptions?.exact === true,
            preview: openOptions?.permanent !== true
        });
    },
    embed,
    pickContainer: (options) => requestContainer(options),
    pickIcon: (options) => requestIcon(options),
    containerIcon: (container) => containerIcon(container),
    icon: (name) => {
        // The chunk is loaded on demand and the component re-resolves when it lands, so this may be
        // called straight from a template before lucide is in the page.
        ensureIcons();
        return resolveIcon(name);
    },
    // Both are overwritten per plugin in `createPluginContext`: a button and a tab have to be
    // attributable to the bundle that asked for them, so that unloading takes them away.
    corner: () => () => undefined,
    views: {
        open: () => Promise.resolve(undefined),
        tab: () => computed(() => undefined),
        setContainer: () => undefined
    },
    openContainers: () => openContainerIds(),
    drag: {
        // The shell's own drag record has more in it — where the drag started, which tab, which block
        // of which document — and none of that is a plugin's business. Narrowed to the one thing a
        // drop target asks: is there a container on the pointer.
        active: computed(() => (activeDrag.value ? { containerId: activeDrag.value.containerId } : undefined)),
        end: () => endDrag()
    },
    previewImage: (images, options) => previewImages(images, options),
    tooltip: (element, label, options) => attachTooltip(element, label, options),
    reserve: (element) => reserveSpace(element)
};

/**
 * The shell's own embed mounter, for **core views** — the chat and a document's sections, which are
 * rendered in this bundle rather than by a plugin and so never receive a `PluginContext`.
 *
 * It is `ui.embed` and not a copy of it deliberately. Everything that makes an embed safe lives in
 * there — the shadow root, the adopted stylesheets, the theme mirror, and the loop guard that stops a
 * document mounting itself — and a second implementation would be a second place for all four to be
 * got wrong.
 */
export function embedRenderer(): UiApi["embed"] {
    return ui.embed;
}
