<script setup lang="ts">
import { logger } from "@/lib/logger";
import { pluginBaseSheet } from "@/lib/plugin-shadow";
import { theme } from "@/lib/theme";
import { uiSheet } from "@/lib/ui-stylesheet";
import { pluginViewFor } from "@/state/plugin-views";
import { tabViewKey, viewScope } from "@/state/view-state";
import { createPluginContext, pluginEpoch, stylesheetsFor } from "@/state/plugins";
import { ConfigProvider } from "reka-ui";
import {
    computed,
    createApp,
    defineComponent,
    h,
    onBeforeUnmount,
    onErrorCaptured,
    onMounted,
    useTemplateRef,
    watch,
    type App
} from "vue";

/**
 * One of a plugin's **container-less** views, isolated exactly as a container instance is (ADR 0052).
 *
 * A tab can hold a surface a plugin draws that is not a container, because the container does not
 * exist yet: the agent's tab is opened, and the *first message* is what creates the conversation.
 * `state/plugin-views.ts` says how the layout stores which view a tab holds; this mounts it.
 *
 * The isolation is the same isolation — its own shadow root, its own Vue application, its own error
 * boundary, the platform's base sheet plus the plugin's — and the one piece that must not diverge,
 * the base sheet, is imported rather than repeated. What is *not* here is everything `ContainerHost`
 * does about containers: there is no id to resolve, no link to follow, no row to wait for, no
 * permission to read. That is the whole reason this is a second component and not a branch in that
 * one.
 *
 * A tab whose plugin is not loaded draws nothing rather than an error. It is a *place*; a bundle that
 * has not arrived yet — or has been uninstalled — should leave an empty tab, not a stack trace, and
 * the plugin loading a moment later fills it in.
 */
const props = defineProps<{
    /** `"<pluginId>:<viewId>"`, from the tab — `dev.note.chat:chat` is the agent's. */
    kind: string;
    /** The tab this view is in — its identity, and what it hands back when it makes a container. */
    tabId: string;
    /** Whether this is the tab in front, in the pane with the focus. */
    active?: boolean;
    /**
     * Where the view's own state is kept, when it is not in a tab: the phone's view screen
     * (`MobileView`). A `tab:` key of a tab no layout holds is released by the next layout change
     * (`retainViews`), which would empty a half-typed question every time anything else moved.
     */
    scope?: string;
}>();

const hostRef = useTemplateRef<HTMLElement>("host");

/** Bumped when this plugin is loaded, replaced or removed. */
const epoch = computed(() => pluginEpoch(pluginIdOf(props.kind)));

let shadow: ShadowRoot | undefined;
let mountPoint: HTMLElement | undefined;
let app: App | undefined;
let disposeContext: (() => void) | undefined;

function pluginIdOf(kind: string): string {
    const at = kind.indexOf(":");
    return at > 0 ? kind.slice(0, at) : "dev.note.chat";
}

function mountInstance(): void {
    teardown();
    const host = hostRef.value;
    const view = pluginViewFor(props.kind);
    if (!host || !view) {
        return;
    }
    const pluginId = pluginIdOf(props.kind);

    shadow ??= host.attachShadow({ mode: "open" });
    shadow.adoptedStyleSheets = [pluginBaseSheet, uiSheet, ...stylesheetsFor(pluginId)];

    const point = document.createElement("div");
    point.className = "note-plugin-root";
    point.dataset.plugin = pluginId;
    point.dataset.noteView = props.kind;
    point.classList.toggle("dark", theme.value === "dark");
    shadow.append(point);
    mountPoint = point;

    // The tab's own state, so a half-typed first message survives the pane being split around it —
    // the same scope a container view gets as `ctx.view`, keyed by the tab rather than by a container
    // this view does not have.
    const scope = viewScope(props.scope ?? tabViewKey(props.tabId));

    const disposers: (() => void)[] = [];
    const ctx = createPluginContext(pluginId, undefined, disposers);
    disposeContext = () => {
        for (const dispose of disposers.splice(0).reverse()) {
            try {
                dispose();
            } catch (error) {
                logger.warn(`plugin ${pluginId} threw while releasing a view resource`, error);
            }
        }
    };

    const boundary = defineComponent({
        name: "PluginViewBoundary",
        setup() {
            onErrorCaptured((error) => {
                logger.warn(`plugin ${pluginId} threw while drawing ${props.kind}`, error);
                return false;
            });
            // `teleportTo`, for the same reason `ContainerHost` sets it: reka portals a select's list
            // and a dialog's content into `body` by default, which is outside this root and outside
            // the sheets adopted on it.
            return () =>
                h(ConfigProvider, { teleportTo: point }, () =>
                    h(view, { ctx, tabId: props.tabId, active: props.active, view: scope })
                );
        }
    });

    const instance = createApp(boundary);
    instance.config.errorHandler = (error) => logger.warn(`plugin ${pluginId} view failed`, error);
    app = instance;
    try {
        instance.mount(point);
    } catch (error) {
        logger.warn(`plugin ${pluginId} view could not be mounted`, error);
    }
}

function teardown(): void {
    if (app) {
        try {
            app.unmount();
        } catch (error) {
            logger.warn("a plugin view threw while unmounting", error);
        }
        app = undefined;
    }
    disposeContext?.();
    disposeContext = undefined;
    mountPoint?.remove();
    mountPoint = undefined;
    if (shadow) {
        shadow.adoptedStyleSheets = [];
    }
}

onMounted(mountInstance);
onBeforeUnmount(teardown);

// The epoch changes when a plugin is loaded, replaced or removed: a tab that was empty because its
// bundle had not arrived draws itself the moment it does.
watch([() => props.kind, epoch], mountInstance);
// Not a remount: `active` is a prop the view reads, and rebuilding the application would throw away
// whatever was typed in it every time the focus moved.
watch(
    () => props.active,
    (value) => {
        if (mountPoint) {
            mountPoint.dataset.noteViewActive = value ? "true" : "false";
        }
    }
);
watch(theme, (value) => mountPoint?.classList.toggle("dark", value === "dark"));
</script>

<template>
    <div ref="host" data-slot="plugin-view" :data-view="kind"></div>
</template>
