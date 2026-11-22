import { createCapabilityRegistry } from "@/lib/capabilities";
import { connection } from "@/lib/connection";
import { containerChain } from "@/lib/container-chain";
import { logger } from "@/lib/logger";
import { ensureContainer } from "@/state/containers";
import { openContainerContext } from "@/state/plugins/context";
import { loadPass, whenPluginsSettled } from "@/state/plugins/load-pass";
import { refreshPluginRegistry } from "@/state/plugins/loader";
import { byContainerType, containerTypeFor, failures, status } from "@/state/plugins/registry";
import { reachability } from "@/state/reachability";
import type { CapabilityRegistry, LinkHandler, SharedContent, ShareResult } from "@note/plugin-api";
import { watch } from "vue";

/**
 * The plugin registry, client side (Note.md §2.3, PLAN Milestone 2.4).
 *
 * It fetches `/api/plugins/runtime`, imports each plugin's proxied ESM entry, activates it once and
 * indexes what it provides. Two things about the indexing are deliberate:
 *
 * - Container types are indexed **by type, never by plugin id**. A container row stores the id of
 *   whatever plugin created it, and if rendering looked containers up that way, replacing the plugin
 *   that owns a type — or renaming it — would orphan every container it ever made. The type is the
 *   contract; the plugin is the current implementation of it.
 * - One plugin failing to load never stops another. Failures are collected, surfaced and retried on
 *   the next registry change, because a shell that refuses to start because one plugin's bundle 404s
 *   is a shell nobody can fix the plugin from.
 *
 * The registry is cut along its seams in `state/plugins/`: what is loaded (`registry`), the load pass
 * (`loader`, `load-pass`) and what a plugin is handed (`context`, `platform-apis`, `ui-api`); the embed
 * mounter is a component's business (`components/plugin/embed.ts`). This module stays the entry
 * point, and keeps what the shell asks of the registry as a whole and the listeners that refresh it.
 */

export {
    acceptsEmbeds,
    containerTypeFor,
    declaringPluginFor,
    installedPlugins,
    pluginEpoch,
    pluginFailureFor,
    pluginRegistryStatus,
    type RegisteredContainerType
} from "@/state/plugins/registry";
export { whenPluginsSettled } from "@/state/plugins/load-pass";
export {
    ensurePluginsLoaded,
    pluginLoadingFor,
    prioritisePluginFor,
    refreshPluginRegistry
} from "@/state/plugins/loader";
export { createContainerContext, createPluginContext, pluginContextFor } from "@/state/plugins/context";
export { embedRenderer } from "@/state/plugins/ui-api";

/**
 * Whether this container, drawn in this element, is a **page**: a place with an undo stack, a
 * selection and a set of drags of its own, rather than a block of the page above it (ADR 0084).
 *
 * Two questions, and they are genuinely different ones.
 *
 * **Can this kind of thing be part of a page?** `ContainerTypeImpl.partOfPage`. A table can — it was
 * made on the page it is on, it lives there, and it is a container at all only because that is how
 * concurrent editing of a grid works. An embedded document cannot: it is a page itself (ADR 0083).
 * The default is `false`, so a type that has said nothing is a page, which is the conservative answer
 * — a drawing has an undo stack of its own and being embedded should not take it away.
 *
 * **Is *this one* part of *this* page?** Where it is filed. The same table embedded on a second page
 * is a reference there, pointing at something that lives elsewhere, and must not join that page's
 * undo. So the container's parent has to be the container whose view this is drawn inside, which is
 * what {@link containerChain} answers — the DOM, because that is where "the page it is on" is a fact
 * rather than an inference.
 *
 * A miss on either lookup means **page**: an unknown type, a container row not fetched yet, a plugin
 * that has not loaded. Getting this wrong in that direction gives an editor its own undo stack, which
 * is what it had before any of this; the other direction would splice two documents' histories
 * together on a guess.
 */
export function isAPage(type: string, container: { id: string; parentId: string | null }, element: Element): boolean {
    if (containerTypeFor(type)?.impl.partOfPage !== true) {
        return true;
    }
    const host = element instanceof HTMLElement ? containerChain(element).find((id) => id !== container.id) : undefined;
    return host === undefined || host !== container.parentId;
}

/** A type something shared from another app can be placed in, and how the share dialog offers it. */
export interface ShareTargetType {
    type: string;
    /** The type's own name, "Document". */
    name: string;
    label: string;
    accepts: ("text" | "files")[];
}

/**
 * The types that take a share (the manifest's `share`) **and** whose plugin loaded with an
 * `acceptShare` to do it — a declaration with nothing behind it would be a row that fails when tapped.
 */
export function shareTargetTypes(): ShareTargetType[] {
    return [...byContainerType.values()].flatMap((entry) =>
        entry.manifest?.share && entry.impl.acceptShare
            ? [
                  {
                      type: entry.type,
                      name: entry.manifest.name,
                      label: entry.manifest.share.label,
                      accepts: entry.manifest.share.accepts
                  }
              ]
            : []
    );
}

/** Places a share in a container, through its type's `acceptShare`, on a context nothing mounts. */
export async function placeShare(containerId: string, content: SharedContent): Promise<ShareResult> {
    const container = await ensureContainer(containerId);
    const entry = containerTypeFor(container.type);
    if (!entry?.impl.acceptShare) {
        throw new Error("That cannot take what was shared.");
    }
    const { ctx, dispose } = await openContainerContext({ pluginId: entry.pluginId, containerId });
    try {
        return (await entry.impl.acceptShare(content, ctx)) ?? { open: containerId };
    } finally {
        dispose();
    }
}

/** The loaded types that open links inside Note, with their handlers ({@link LinkHandler}). */
export function linkHandlingTypes(): { type: string; handler: LinkHandler }[] {
    return [...byContainerType.values()].flatMap((entry) =>
        entry.impl.links ? [{ type: entry.type, handler: entry.impl.links }] : []
    );
}

/** Opens `url` from a container, through its type's link handler, on a context nothing mounts. */
export async function openLinkIn(containerId: string, url: string): Promise<string | undefined> {
    const container = await ensureContainer(containerId);
    const entry = containerTypeFor(container.type);
    if (!entry?.impl.links) {
        return undefined;
    }
    const { ctx, dispose } = await openContainerContext({ pluginId: entry.pluginId, containerId });
    try {
        return await entry.impl.links.open(url, ctx);
    } finally {
        dispose();
    }
}

/**
 * The types a dropped file can become (the manifest's `imports`) **and** whose plugin loaded with an
 * `importFile` to do it — for the same reason as {@link shareTargetTypes}: a declaration with nothing
 * behind it would turn a file that uploads fine into one that fails.
 *
 * **Waits for the whole load pass, unbounded.** A drop in the first seconds after opening the app —
 * which is when somebody who opened it *to* drop something does it — arrived before the plugins had
 * finished loading: a `.hyl` became a file, and with the file plugin not there yet either, a PDF was
 * refused as "no installed plugin provides a file container type". {@link whenPluginsSettled} gives
 * up after four seconds so that a plugin asking from inside its own activation cannot deadlock;
 * nothing inside the pass drops files, so this waits for it to end.
 */
export async function importingTypes(): Promise<{ type: string; extensions: string[] }[]> {
    // The pass logs and records its own failures (`runRefresh`); here only its end matters.
    await loadPass.queue.catch(() => undefined);
    return [...byContainerType.values()].flatMap((entry) =>
        entry.manifest?.imports && entry.impl.importFile
            ? [{ type: entry.type, extensions: entry.manifest.imports.extensions }]
            : []
    );
}

/** Fills the just-created `containerId` from `file`, through its type's `importFile`, on a context nothing mounts. */
export async function importInto(containerId: string, type: string, file: File): Promise<void> {
    const entry = containerTypeFor(type);
    if (!entry?.impl.importFile) {
        throw new Error(`Nothing can read a file into a ${type}.`);
    }
    const { ctx, dispose } = await openContainerContext({ pluginId: entry.pluginId, containerId });
    try {
        await entry.impl.importFile(file, ctx);
    } finally {
        dispose();
    }
}

/**
 * The capability registry as the *shell* sees it (§2.5).
 *
 * Plugins get their own registry, scoped to their id and to the container they are rendering, but the
 * shell itself sometimes needs a capability too: dropping a file onto the sidebar has to become a file
 * container without the sidebar knowing which plugin — if any — provides that type. Resolution and
 * logging are identical; only the caller's name differs, and `shell` is not a plugin id so it can
 * never collide with one.
 *
 * Because the shell is not a rendered container instance, a capability invoked through this one must
 * carry its target as `containerId` in the arguments — that is the only thing `invoke` routes on.
 */
export const shellCapabilities: CapabilityRegistry = createCapabilityRegistry(
    { pluginId: "shell" },
    openContainerContext,
    whenPluginsSettled
);

// --- registry changes -------------------------------------------------------------------------------

connection.on((message) => {
    if (message.channel === "notify" && message.type === "readChanged" && message.read === "plugins") {
        void refreshPluginRegistry();
        return;
    }
    if (message.channel !== "system" || message.type !== "pluginChanged") {
        return;
    }
    logger.info(`plugin registry changed: ${message.pluginId} ${message.change}`);
    void refreshPluginRegistry();
});

/**
 * A reconnect means every `pluginChanged` frame in between was missed. Refetching is cheap — nothing
 * is reloaded unless a version actually moved.
 *
 * A *re*connect: the first connection of a window that has just asked is the same question twice in
 * the same second (ADR 0135). A desktop window's socket ends in its own app and does not drop when
 * the server does; the app checks for it on reconnecting and says `readChanged` if anything moved.
 */
/*
 * **And when the server comes back, for plugins that failed while it was gone.**
 *
 * In the desktop and Android apps the window's socket ends in the app and does not drop with the
 * server, so the reconnect above never happens there — and a plugin whose code could not be had (a
 * copy still arriving, an app that had just been woken) stayed failed until the page was reloaded:
 * "could not be loaded", and a chat that never drew. The app says when the server is back, and that
 * is the moment to try again.
 */
watch(reachability, (now, before) => {
    const failedPlugins = failures.value.some((failure) => failure.pluginId !== "");
    if (now === "online" && before !== "online" && loadPass.started && (failedPlugins || status.value === "error")) {
        void refreshPluginRegistry();
    }
});

let connectedBefore = false;
watch(connection.state, (state, previous) => {
    if (state === "open" && previous !== "open") {
        // Or a first connection after a first load that failed, which is the earliest good news.
        if ((connectedBefore || status.value === "error") && loadPass.started) {
            void refreshPluginRegistry();
        }
        connectedBefore = true;
    }
});
