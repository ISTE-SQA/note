<script setup lang="ts">
import { logger } from "@/lib/logger";
import { pluginBaseSheet } from "@/lib/plugin-shadow";
import { theme } from "@/lib/theme";
import { uiSheet } from "@/lib/ui-stylesheet";
import { hitLocation } from "@/components/search/location";
import { containerTypeFor, stylesheetsFor } from "@/state/plugins";
import type { ContainerSearchHit, HitRowContext } from "@note/plugin-api";
import { ConfigProvider } from "reka-ui";
import { computed, createApp, h, onBeforeUnmount, onMounted, useTemplateRef, watch, type App } from "vue";

/**
 * One hit drawn by the plugin that declared its type (ADR 0059).
 *
 * **A shadow root per row**, with that plugin's stylesheets adopted, exactly as `ContainerHost` mounts
 * an instance. The alternative — one root for the whole list, adopting the union of every contributing
 * plugin's sheets — is cheaper and reintroduces precisely what shadow roots exist here to prevent: a
 * ranked list interleaves plugins, so there is no grouping that avoids the union without breaking the
 * ordering, and Excalidraw's or MediaWiki's global CSS would then repaint somebody else's rows.
 *
 * The cost is a Vue application per row and it is paid only by types that opt in: the list pages at
 * twenty, and the shell's own row is an ordinary component in the shell's own tree that mounts nothing.
 *
 * **The plugin that draws is the one that declared `hit.type`**, never the one whose container is
 * being searched — a search under a folder returns documents, mails and drawings at once, and the
 * plugin that knows how to draw a mail is the one that declared mail.
 */
const props = defineProps<{
    hit: ContainerSearchHit;
    /**
     * The *searched* container's context where there is one, so a row can reach `ui` and `containers`.
     * Never the hit's — see `renderHit`.
     *
     * The palette and the start page search everything and stand in no container, and hand the
     * declaring plugin's own context instead (`rows.ts`). Both carry what a row actually uses; a row
     * that wants the searched container narrows with `"container" in ctx` and has an answer for when
     * it is not there.
     */
    ctx: HitRowContext;
    /**
     * The container being searched, where there is one — the panel's, and nothing in the two lists
     * that search everything. What the hit's {@link HitLocation} is worked out relative to.
     */
    scope?: string;
    /** Whether the type answered this section itself, so its rows are places inside it (ADR 0113). */
    claimed?: boolean;
    /** What was searched for, handed to the row so it can mark the words in what it draws. */
    query?: string;
}>();

const host = useTemplateRef<HTMLElement>("host");

/**
 * Where the hit is, relative to where the reader is standing (ADR 0064).
 *
 * Worked out **here** rather than in the plugin's row, because it takes two things a plugin does not
 * have: what this list is scoped to, and which container types capture a subtree. A row that built a
 * breadcrumb out of `hit.path` on its own would name the searched container on every one of twenty
 * rows, and would name wherever this instance happens to file its RocketChat account besides.
 */
const location = computed(() => hitLocation(props.hit, props.scope, props.claimed));
// Read inside the plugin application's own render below rather than pushed into it: reactivity is not
// scoped to an application, so a row re-renders with a new location without being remounted for it.

let shadow: ShadowRoot | undefined;
let app: App | undefined;

function teardown(): void {
    if (app) {
        try {
            app.unmount();
        } catch (error) {
            logger.warn("a search hit row threw while unmounting", error);
        }
        app = undefined;
    }
    if (shadow) {
        shadow.replaceChildren();
        // The root outlives the row (`attachShadow` is once per element), so its sheets have to be
        // dropped explicitly — the same reason `ContainerHost` clears them.
        shadow.adoptedStyleSheets = [];
    }
}

function mount(): void {
    teardown();
    const element = host.value;
    const registration = containerTypeFor(props.hit.type);
    const component = registration?.impl.renderHit;
    if (!element || !registration || !component) {
        return;
    }

    shadow ??= element.attachShadow({ mode: "open" });
    shadow.adoptedStyleSheets = [pluginBaseSheet, uiSheet, ...stylesheetsFor(registration.pluginId)];

    const point = document.createElement("div");
    point.className = "note-plugin-root";
    point.dataset.plugin = registration.pluginId;
    point.dataset.containerType = props.hit.type;
    point.classList.toggle("dark", theme.value === "dark");
    shadow.append(point);

    // `teleportTo`, for the same reason `ContainerHost` sets it (ADR 0026): a `@note/ui` tooltip or
    // popover in a row would otherwise portal into `body`, outside the sheet adopted above.
    const instance = createApp({
        name: "SearchHitBoundary",
        render: () =>
            h(ConfigProvider, { teleportTo: point }, () =>
                h(component, { hit: props.hit, ctx: props.ctx, location: location.value, query: props.query ?? "" })
            )
    });
    // A row that throws must not take the result list with it. There is no retry card here — the row
    // is one line in a list, and an empty line the reader can scroll past beats a broken panel.
    instance.config.errorHandler = (error) => {
        logger.warn(`plugin ${registration.pluginId} failed to draw a search hit`, error);
    };
    app = instance;
    try {
        instance.mount(point);
    } catch (error) {
        logger.warn(`plugin ${registration.pluginId} failed to draw a search hit`, error);
    }
}

// Remounted rather than re-rendered when the hit changes: the list is keyed by hit id, so this only
// fires when a row is genuinely reused, and a fresh application is cheaper to reason about than a
// prop update crossing into a plugin's own tree.
watch(() => props.hit.id, mount);
watch(theme, () => {
    (shadow?.firstElementChild as HTMLElement | undefined)?.classList.toggle("dark", theme.value === "dark");
});

onMounted(mount);
onBeforeUnmount(teardown);
</script>

<template>
    <div ref="host" class="min-w-0 flex-1" data-testid="plugin-hit-row" :data-container-type="hit.type"></div>
</template>
