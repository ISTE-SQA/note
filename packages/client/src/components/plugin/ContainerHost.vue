<script setup lang="ts">
import { bootFinished } from "@/lib/boot-timeline";
import { openMark } from "@/lib/open-trace";
import { Button } from "@note/ui/button";
import { Skeleton } from "@note/ui/skeleton";
import { pluginBaseSheet } from "@/lib/plugin-shadow";
import { uiSheet } from "@/lib/ui-stylesheet";
import { logger } from "@/lib/logger";
import { theme } from "@/lib/theme";
import { coreViewFor } from "@/components/plugin/core-views";
import ContainerListing from "@/components/listing/ContainerListing.vue";
import { describeType, isStructural } from "@/state/container-types";
import { compact } from "@/state/compact";
import { containerPresence, containersById } from "@/state/containers";
import { registerContainerInstance } from "@/state/container-instances";
import { pluginOverlays } from "@/state/mobile";
import {
    containerTypeFor,
    createContainerContext,
    isAPage,
    declaringPluginFor,
    pluginEpoch,
    pluginFailureFor,
    pluginLoadingFor,
    prioritisePluginFor,
    pluginRegistryStatus,
    refreshPluginRegistry,
    stylesheetsFor,
    type RegisteredContainerType
} from "@/state/plugins";
import type { ContainerContext } from "@note/plugin-api";
import type { RenderMode } from "@note/protocol";
import { ConfigProvider } from "reka-ui";
import { FolderTree, Ghost, Puzzle, RotateCcw, TriangleAlert } from "@lucide/vue";
import {
    computed,
    createApp,
    defineComponent,
    h,
    nextTick,
    onBeforeUnmount,
    onErrorCaptured,
    onMounted,
    ref,
    useTemplateRef,
    watch,
    type App,
    type Component
} from "vue";

/**
 * One container instance, isolated (Note.md §2.4.1).
 *
 * Every instance gets its own shadow root, its own Vue application and its own error boundary. The
 * shadow root is what stops Excalidraw's or MediaWiki's global CSS from repainting the shell; the
 * separate application is what stops a plugin's render error from unmounting it.
 */
const props = defineProps<{
    containerId: string;
    mode: RenderMode;
    readonly?: boolean;
    /**
     * Which view this instance is, for `ctx.view` (`state/view-state.ts`). A pane passes its tab's
     * key; an embed is keyed under whatever it is inside. Absent means "this view has no identity" —
     * an export, a screenshot — and the plugin gets a scope that goes nowhere.
     */
    viewKey?: string;
}>();

const hostRef = useTemplateRef<HTMLElement>("host");
const failure = ref<{ pluginId: string; message: string } | undefined>(undefined);

let shadow: ShadowRoot | undefined;
let mountPoint: HTMLElement | undefined;
let app: App | undefined;
let disposeContext: (() => void) | undefined;
/** Takes this instance out of the registry the search panel reaches `reveal` through (ADR 0059). */
let unregister: (() => void) | undefined;
/** Guards the deferred teardown in `fail` against a retry that has already started a new instance. */
let generation = 0;

/**
 * Whether this instance has a sheet, a dialog or a menu open, counted in `pluginOverlays` so the
 * phone's shell can lift the page over its bars (`MobilePage`). They are what reka teleports into the
 * mount point (`teleportTo` below), so they are its direct children and a `childList` observer on it
 * sees each arrive and leave — leave after its closing animation, which is when it stops covering
 * anything.
 */
let overlays: MutationObserver | undefined;
let overlayOpen = false;
const OVERLAY = "[data-reka-popper-content-wrapper], [role=dialog], [role=alertdialog]";

function watchOverlays(point: HTMLElement): void {
    overlays = new MutationObserver(() => markOverlay([...point.children].some((child) => child.matches(OVERLAY))));
    overlays.observe(point, { childList: true });
}

function markOverlay(open: boolean): void {
    if (open !== overlayOpen) {
        overlayOpen = open;
        pluginOverlays.value += open ? 1 : -1;
    }
}

/**
 * What this host is actually showing.
 *
 * A **link** is a second name for a container that lives somewhere else (§2.3), so what gets mounted
 * is what it points at — resolved here, in the one place every door leads through, rather than at
 * each of them. A tab restored from a saved layout, an embed written by a drag, and a click in the
 * sidebar all arrive with an id and none of them should have to ask whether it is a real one.
 */
const containerId = computed(() => containersById.get(props.containerId)?.linkTo ?? props.containerId);

const container = computed(() => containersById.get(containerId.value));

/**
 * **The plugin decides whether there is anything to draw**, including for a structural type.
 *
 * This used to be settled here: `structural` meant no view, so a directory in a tab was a sentence
 * saying so and the plugin was never asked. That was true while the directory plugin drew only an
 * embed, and stopped being true the moment it drew a pane — a place you can open is a listing, and
 * refusing to mount one because of a flag about the *tree* would have been the shell overruling the
 * plugin about the plugin's own type.
 *
 * So `render(mode)` is asked, and a type that answers with nothing — a calendar period, a wiki's
 * files — lands on {@link noView} instead. The flag still decides the wording, because "holds other
 * containers" is the honest thing to say about a place and not about a record.
 */
const structural = computed(() => isStructural(container.value?.type));
const typeLabel = computed(() => describeType(container.value?.type)?.label.toLowerCase() ?? "container");

/** Set when the plugin was asked for a view in this mode and had none. See {@link prepare}. */
const noView = ref(false);

/**
 * Whether the platform has this container for this reader, and whether it has decided yet.
 *
 * **The store is not the world.** `containersById` holds what the copy has delivered; an embed can
 * name anything — a chat message embedding an event that lives in a calendar this tab has never been
 * near. Reading the store and finding nothing used to fall all the way through to "no installed
 * plugin provides the container type ``", with an empty type in the message, which blames the plugin
 * registry for a container the shell simply had not been told about.
 *
 * `containerPresence`, not a fetch kept in a ref: a container that is gone and one that is not ours
 * arrive here the same way — as `missing`, a sentence about the container rather than about plugins —
 * and one that has not arrived *yet* stops being missing the moment it does. That last part is the
 * bug this replaced: the answer was taken once, so a pane opened on a container a fraction of a
 * second before its row landed said "That container is not here" until the tab was reloaded.
 */
const presence = containerPresence(containerId);
// A container in the trash counts as missing here, which is what a tab opened on one has always
// shown: the sentence below already names deletion as one of the two reasons, and for a whole pane
// there is nothing to be gained by waiting to see whether it comes back.
const missing = computed(() => presence.value === "absent" || presence.value === "trashed");
const fetching = computed(() => presence.value === "loading");

/**
 * A type the platform renders itself — the agent's chat, and so far nothing else (see `core-views`).
 *
 * Checked before the plugin registry and mounted as an ordinary component of this application: there
 * is no shadow root, no separate Vue app and no error boundary, because all three exist to hold a
 * third party at arm's length and this code is in the same bundle as the code hosting it.
 */
const coreView = computed(() => coreViewFor(container.value?.type, props.mode));

const registration = computed(() => (coreView.value ? undefined : containerTypeFor(container.value?.type)));

/**
 * Says which plugin this pane is waiting for, so the registry loads that one first.
 *
 * The registry has no idea what is on screen — it loads what the server listed, in the order the
 * server listed it — so the plugin a person is actually waiting for used to come up wherever its name
 * happened to fall. This is the only place that knows, and saying so costs a map lookup.
 *
 * Not a fetch and not a guard: `registration` is reactive and the pane draws the moment the plugin
 * registers, whether or not this hurried it along.
 */
watch(
    () => (coreView.value ? undefined : container.value?.type),
    (type) => {
        prioritisePluginFor(type);
    },
    { immediate: true }
);

const epoch = computed(() => pluginEpoch(registration.value?.pluginId));
const pending = computed(
    () =>
        !registration.value &&
        !coreView.value &&
        !missing.value &&
        (fetching.value ||
            pluginRegistryStatus.value === "idle" ||
            pluginRegistryStatus.value === "loading" ||
            // Its plugin is being tried (again) right now: neither "not installed" nor last time's error.
            pluginLoadingFor(container.value?.type))
);

/**
 * Everything that can go wrong here, as one thing to render: the registry never arrived, the plugin's
 * bundle would not load, or its component threw. Three different problems with the same shape — a
 * name, a message and something to retry — and only the retry actually differs.
 *
 * "No plugin provides this type" is deliberately *not* one of them: a container whose plugin has not
 * been installed is a normal state of the system, not a fault, and it gets its own quiet message.
 */
const problem = computed(() => {
    if (failure.value) {
        return {
            title: "This view could not be rendered",
            pluginId: failure.value.pluginId,
            message: failure.value.message,
            retry: () => mountInstance()
        };
    }
    if (registration.value || coreView.value) {
        return undefined;
    }
    const reload = () => void refreshPluginRegistry();
    // The empty id is the registry request itself failing, as opposed to one plugin failing.
    const registryFailure = pluginRegistryStatus.value === "error" ? pluginFailureFor("") : undefined;
    if (registryFailure) {
        return { title: "Plugins could not be loaded", pluginId: "", message: registryFailure.message, retry: reload };
    }
    // Being tried again: that is pending, not the error from last time (`pending`).
    if (pluginLoadingFor(container.value?.type)) {
        return undefined;
    }
    const loadFailure = pluginFailureFor(declaringPluginFor(container.value?.type)?.pluginId);
    return loadFailure
        ? {
              title: `${loadFailure.name} could not be loaded`,
              pluginId: loadFailure.pluginId,
              message: loadFailure.message,
              retry: reload
          }
        : undefined;
});

function mountInstance(): void {
    teardown();
    failure.value = undefined;
    noView.value = false;

    const host = hostRef.value;
    const active = registration.value;
    if (!host || !active || !container.value) {
        return;
    }
    const pluginId = active.pluginId;
    const mine = ++generation;

    // `open`, not `closed`. The boundary the platform is buying is style isolation and a hard stop on
    // accidental DOM reach-through; it is not a security boundary against a hostile author, who runs
    // in the same realm and could read a closed root through the element that owns it anyway. Open
    // roots keep the shell inspectable in devtools and let the e2e suite see inside.
    shadow ??= host.attachShadow({ mode: "open" });

    // Constructed sheets, adopted — never a `<style>` tag (blocked by `style-src`, and rewritable by
    // the plugin) and never a `<link>` (a second network round trip per instance).
    shadow.adoptedStyleSheets = [pluginBaseSheet, uiSheet, ...stylesheetsFor(pluginId)];

    const point = document.createElement("div");
    point.className = "note-plugin-root";
    point.dataset.plugin = pluginId;
    point.dataset.containerType = active.type;
    // Read back by `UiApi.embed` walking up through the shadow roots: it is how the shell knows which
    // containers are already open above an embed, and therefore how a document that embeds itself is
    // stopped before it mounts forever.
    point.dataset.noteContainer = containerId.value;
    // Read back by `UiApi.embed` walking the same way, so that a container embedded in this one is
    // keyed *under* this view and released with it.
    if (props.viewKey) {
        point.dataset.noteViewKey = props.viewKey;
    }
    // Where one page ends and another begins (ADR 0084). Absent on a *block* — a table made here and
    // filed here — so that the editors inside it are in the same scope as the prose around them, and
    // present on everything else, which is every view that is a page in its own right: a tab, and an
    // embedded document.
    if (isAPage(active.type, container.value, host)) {
        point.dataset.notePage = "";
    }
    applyTheme(point);
    shadow.append(point);
    mountPoint = point;
    watchOverlays(point);

    const prepared = prepare(pluginId, mine, active, shadow);
    if (!prepared) {
        return;
    }
    const { ctx, view } = prepared;

    /**
     * Announce the instance. After `prepare`, so nothing is published that failed to build; before
     * `mount`, because a plugin's `setup` may itself ask what is open, and an instance that is
     * half-mounted is still the instance in this view.
     */
    unregister = registerContainerInstance({
        viewKey: props.viewKey ?? "",
        containerId: containerId.value,
        type: active.type,
        ctx,
        impl: active.impl
    });

    const boundary = defineComponent({
        name: "PluginBoundary",
        setup() {
            onErrorCaptured((error) => {
                fail(pluginId, mine, error);
                // Stop here: the instance is about to be torn down, and letting the error propagate
                // only produces a second report from a tree that no longer exists.
                return false;
            });
            /**
             * `teleportTo` is what makes a `@note/ui` popover work in here at all (ADR 0004).
             *
             * reka-ui portals a select's list, a dropdown's menu and a dialog's content out of the
             * component and into `body` by default — which is outside this shadow root, where the
             * sheet adopted above does not reach, so the popup would render as unstyled text in the
             * top-left of the page. Pointing it at the mount element instead keeps the whole tree
             * inside the boundary.
             *
             * Set here rather than by each plugin because it is a property of *being mounted by the
             * platform*, not a choice a plugin should have to know to make. A plugin that renders its
             * own reka-ui components gets it for free.
             */
            return () => h(ConfigProvider, { teleportTo: point }, () => h(view, { ctx }));
        }
    });

    const instance = createApp(boundary);
    // The two handlers genuinely catch different things. `onErrorCaptured` sees errors raised inside
    // the boundary's descendants — render, lifecycle hooks, watchers. It never sees an error thrown
    // by the boundary's own setup, nor one raised after the boundary was already unmounted; the
    // app-level handler does. Error handlers are per application, which is another reason each
    // instance gets its own rather than sharing the shell's.
    instance.config.errorHandler = (error, _instance, info) => {
        fail(pluginId, mine, error, info);
    };
    app = instance;
    try {
        instance.mount(point);
        // The first container drawn as a whole view is what somebody opening the app was waiting for.
        if (props.mode === "full") {
            bootFinished("content", { type: active.type, plugin: pluginId });
            openMark("mounted", active.type);
        }
    } catch (error) {
        fail(pluginId, mine, error);
    }
}

/**
 * Builds the context and asks the plugin for its component. Both can throw — `render` is plugin code
 * running before Vue is anywhere near it — so both are behind the same boundary as everything else.
 */
function prepare(
    pluginId: string,
    mine: number,
    active: RegisteredContainerType,
    root: ShadowRoot
): { ctx: ContainerContext; view: Component } | undefined {
    try {
        const context = createContainerContext({
            pluginId,
            containerId: containerId.value,
            mode: props.mode,
            readonly: props.readonly === true,
            viewKey: props.viewKey,
            root
        });
        // Registered before `render` runs, so a throw from `render` still releases the context.
        disposeContext = context.dispose;
        const view = active.impl.render?.(props.mode);
        if (!view) {
            // A type with nothing to show in this mode (§2.3) — a calendar period, a wiki's files.
            // Not an error: those are places the tree expands, and anything that asked for one here
            // gets a sentence saying so rather than an empty pane.
            context.dispose();
            disposeContext = undefined;
            noView.value = true;
            return undefined;
        }
        return { ctx: context.ctx, view };
    } catch (error) {
        fail(pluginId, mine, error);
        return undefined;
    }
}

function fail(pluginId: string, mine: number, error: unknown, info?: string): void {
    if (mine !== generation) {
        return;
    }
    logger.error(`plugin ${pluginId} failed to render ${containerId.value}`, info ?? "", error);
    failure.value = { pluginId, message: error instanceof Error ? error.message : String(error) };
    // Deferred: unmounting from inside Vue's own error path re-enters the renderer it is already
    // unwinding. By the next tick the failure card is what the user is looking at anyway.
    void nextTick(() => {
        if (mine === generation) {
            teardown();
        }
    });
}

function teardown(): void {
    // First: what is being torn down must stop being announced as live before anything can observe
    // it half-gone. The release is a no-op if a remount has already published a newer instance.
    unregister?.();
    unregister = undefined;
    if (app) {
        try {
            app.unmount();
        } catch (error) {
            logger.warn("plugin instance threw while unmounting", error);
        }
        app = undefined;
    }
    // After the components are gone, so a plugin's `onDispose` runs against a settled tree.
    disposeContext?.();
    disposeContext = undefined;
    overlays?.disconnect();
    overlays = undefined;
    markOverlay(false);
    mountPoint?.remove();
    mountPoint = undefined;
    // The root outlives the instance (`attachShadow` is once per element), so its sheets have to be
    // dropped explicitly — a disabled plugin's CSS lingering in an empty root is a small leak that
    // becomes a confusing one the day two plugins share a container type.
    if (shadow) {
        shadow.adoptedStyleSheets = [];
    }
}

/**
 * Mirrors the theme class into the shadow root. Token *values* inherit across the boundary on their
 * own, but Tailwind's `dark:` variant compiles to a `.dark` ancestor selector, and a descendant
 * combinator does not cross a shadow boundary — without this, every `dark:` utility in a plugin's
 * stylesheet would be dead code.
 */
function applyTheme(element: HTMLElement): void {
    element.classList.toggle("dark", theme.value === "dark");
}

onMounted(() => {
    mountInstance();
});
onBeforeUnmount(() => {
    generation += 1;
    teardown();
});

watch(containerId, () => {
    // A pane showing something else has no use for the last container's head start, and holding it
    // would keep a document subscribed for a page nobody is looking at.
});

watch([containerId, () => props.mode, registration, epoch], () => {
    mountInstance();
});

watch(theme, () => {
    if (mountPoint) {
        applyTheme(mountPoint);
    }
});
</script>

<template>
    <div class="relative h-full min-h-0" data-slot="container-host">
        <!--
            The shadow host stays in the tree while a failure is shown: `attachShadow` may only be
            called once per element, and re-creating the element would throw away the retry.

            `isolate` is what keeps a plugin's own layering *inside* the plugin. A shadow root hides
            styles, not stacking: a `z-index` written in there competes with the shell's, because
            neither the host nor the root makes a stacking context on its own. RocketChat's sticky
            search bar (`z-index: 1`) therefore painted over the pane's split overlay — a hint drawn
            by the shell, on top of everything, ending up underneath the plugin it was drawn over.
            One line here answers it for every plugin rather than one z-index at a time.

            **A pane only, never an embed.** The shell's overlays are drawn over panes, so the pane's
            host is the one boundary that question needs. An embed that isolated itself as well
            trapped its own popups inside its card: a table's row menu in a document, reaching past the
            bottom of the table, went *under* the next embed on the page — its grips and cells took the
            clicks meant for "Delete row", because the later card paints on top of the earlier one.
            Styles do not leak either way; that is the shadow root's job, not this class's.

            It cuts both ways: a plugin's own modal surface cannot paint over the shell either, and on
            a phone the header and the bottom bar are the shell's. Its sheets and menus are counted
            instead (`watchOverlays`), and the phone lifts the page that holds them over both while
            one is open — so a chat message's long-press sheet covers the bar as the tree's does.

            `data-phone` is the same problem once more, for the menus a plugin opens. They are
            restyled into a panel at the bottom edge on a phone by a rule in `@note/ui/base.css`, and
            reka teleports them *into this element* (ADR 0004) — so a selector rooted at the document
            never reaches them, and the shell's own `data-phone` on `<html>` is on the far side of a
            shadow boundary. The attribute is put where the menus land.
        -->
        <div
            v-show="!failure && registration && !noView"
            ref="host"
            class="h-full"
            :class="mode === 'full' && 'isolate'"
            :data-phone="compact || undefined"
        />

        <div v-if="problem" class="flex h-full items-start justify-center overflow-hidden p-6">
            <div class="w-full max-w-lg rounded-lg border border-destructive/40 bg-card p-4 text-card-foreground">
                <div class="flex items-center gap-2 text-sm font-medium">
                    <TriangleAlert class="size-4 text-destructive" />
                    {{ problem.title }}
                </div>
                <p v-if="problem.pluginId" class="mt-2 text-xs text-muted-foreground">{{ problem.pluginId }}</p>
                <p class="mt-2 break-words text-sm">{{ problem.message }}</p>
                <Button class="mt-4" size="sm" variant="outline" @click="problem.retry()">
                    <RotateCcw class="size-4" />
                    Try again
                </Button>
            </div>
        </div>

        <div v-else-if="pending" class="flex h-full flex-col gap-3 p-6">
            <Skeleton class="h-6 w-48" />
            <Skeleton class="h-4 w-full max-w-prose" />
            <Skeleton class="h-4 w-full max-w-sm" />
        </div>

        <!--
            `data-note-container` is how anything walking the DOM asks what it is inside (`state/
            plugins.ts`): which containers are already open above an embed, and whether a container
            drawn in this view is part of the page this view belongs to. A plugin's view gets it from
            the mount point inside its shadow root; a **core view** is an ordinary component with
            neither, so nothing above its contents said which container was being drawn — and a
            picture of a page grew a card the moment one of that page's headings was opened on its own
            (2026-09-21). Passed through as an attribute, so the view itself need not know.
        -->
        <component
            :is="coreView"
            v-else-if="coreView"
            class="h-full"
            :container-id="containerId"
            :data-note-container="containerId"
            :mode="mode"
            :view-key="viewKey"
        />

        <!--
            A place whose plugin draws nothing is still a place, and what is in it is worth looking at:
            the platform lists it, with the listing a directory gets. This used to be a sentence saying
            the contents were in the sidebar, which is true, and is the shell declining the request.
        -->
        <ContainerListing v-else-if="noView && structural" :container-id="containerId" />

        <div v-else-if="noView" class="flex h-full items-center justify-center p-10">
            <p
                class="flex max-w-prose select-none flex-col items-center gap-2 text-center text-sm text-muted-foreground"
            >
                <FolderTree class="size-5" />
                <span class="text-base font-medium text-foreground">{{ container?.title }}</span>
                This {{ typeLabel }} has nothing to show here.
            </p>
        </div>

        <!-- A container the platform could not hand over: deleted, or not this reader's to see. Said
             as a fact about the container, because blaming a missing plugin for it — which is what
             this used to do, with an empty type in the sentence — sends somebody looking in the
             settings for a plugin that is installed and fine. -->
        <div v-else-if="missing" class="flex h-full items-center justify-center p-6">
            <p
                class="flex max-w-prose select-none flex-col items-center gap-2 text-center text-sm text-muted-foreground"
            >
                <Ghost class="size-5" />
                <span class="text-base font-medium text-foreground">That container is not here</span>
                It has been deleted, or it is not shared with you.
            </p>
        </div>

        <div v-else-if="!registration" class="flex h-full items-center justify-center p-10">
            <p
                class="flex max-w-prose select-none flex-col items-center gap-2 text-center text-sm text-muted-foreground"
            >
                <Puzzle class="size-5" />
                <span class="text-base font-medium text-foreground">{{ container?.title }}</span>
                No installed plugin provides the container type
                <code class="rounded bg-muted px-1 py-0.5 text-xs">{{ container?.type }}</code
                >. Install or enable its plugin to see it.
            </p>
        </div>
    </div>
</template>
