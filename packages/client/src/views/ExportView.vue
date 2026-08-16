<script setup lang="ts">
import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
import { uiSheet } from "@/lib/ui-stylesheet";
import { api } from "@/state/auth";
import { ensureContainer } from "@/state/containers";
import { containerTypeFor, createContainerContext, ensurePluginsLoaded, stylesheetsFor } from "@/state/plugins";
import type { AuthResult, ExportFormat, User } from "@note/protocol";
import { createApp, onBeforeUnmount, onMounted, ref, useTemplateRef, type App } from "vue";
import { useRoute } from "vue-router";

/**
 * The page the render service loads (Note.md D13, ADR 0006).
 *
 * It is a client session with no user in front of it: a headless Chromium opens this URL carrying a
 * render token, and everything the shell normally does at startup — adopt a session, open the socket,
 * load the plugin registry — has to happen here instead, because the shell is not on this route. What
 * it then mounts is the container type's *exportable* projection (§5), not its view: no editor, no
 * presence, no chrome.
 *
 * Readiness is the contract with the renderer. `data-export-ready="true"` on this component's root is
 * what tells the browser to take the picture, and it is set only after the mounted projection has set
 * its own — a document fetches its CRDT over a WebSocket, so the first paint is an empty page and
 * anything that screenshots it is photographing a race. `data-export-error` is the other half: a
 * failure that will never resolve is reported in one attribute rather than as a thirty-second
 * timeout with nothing in the log.
 */

/** How long the mounted projection has to signal readiness before this page gives up on it. */
const readinessTimeoutMs = 20_000;
/** Cheaper than a MutationObserver over a plugin's whole subtree, and a frame or two is not a race. */
const readinessPollMs = 50;

/**
 * The platform's base sheet for the plugin's shadow root, the same one `ContainerHost` uses and for
 * the same reason: the design tokens cross the boundary by inheritance, and adopting the shell's own
 * stylesheet would hand the plugin every utility class we have.
 *
 * The shared `@note/ui` sheet is adopted next to it, exactly as a tab does. That is not a nicety: a
 * plugin's own stylesheet is now Tailwind utilities compiled against the assumption that preflight,
 * the `@property` block and the theme are already in the root (ADR 0026). Without it an export gets
 * UA defaults underneath our utilities — bullets on lists, margins on paragraphs — in the one place
 * nobody is looking at the screen.
 */
const baseSheet = new CSSStyleSheet();
baseSheet.replaceSync(`
    :host { display: block; }
    .note-plugin-root, .note-plugin-root *, .note-plugin-root *::before, .note-plugin-root *::after {
        box-sizing: border-box;
    }
`);

const route = useRoute();
const hostRef = useTemplateRef<HTMLElement>("host");

const ready = ref(false);
const failure = ref<string | undefined>(undefined);

let instance: App | undefined;
let disposeContext: (() => void) | undefined;

/**
 * Seeds the API client with the render token.
 *
 * `setSession` is the only way into the client's in-memory token — which is the right design, and it
 * takes a whole `AuthResult` because a login produces one. So the user is fetched rather than
 * invented: it is one request, it proves the token works before anything else is attempted, and it
 * means nothing downstream is looking at a fabricated account. The lifetime comes out of the token's
 * own `exp`, because the client refreshes at 80% of what it is told and there is no refresh cookie in
 * this browser to recover with if that number is a guess.
 */
async function adoptRenderToken(token: string): Promise<void> {
    const response = await fetch("/api/auth/me", { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) {
        throw new Error(`the render token was refused with ${response.status}`);
    }
    const user = (await response.json()) as User;
    const result: AuthResult = { accessToken: token, expiresIn: secondsUntilExpiry(token), user };
    api.setSession(result);
}

/** The `exp` claim, as seconds from now. The signature is the server's business; this is arithmetic. */
function secondsUntilExpiry(token: string): number {
    try {
        const payload = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as {
            exp?: number;
        };
        const remaining = (payload.exp ?? 0) - Math.floor(Date.now() / 1000);
        if (remaining > 0) {
            return remaining;
        }
    } catch {
        // A token this page cannot read is still a token the server might accept; fall through.
    }
    return 60;
}

/** Resolves once the plugin's own root reports itself finished, or rejects when it never does. */
async function whenProjectionReady(point: HTMLElement): Promise<void> {
    const deadline = Date.now() + readinessTimeoutMs;
    while (Date.now() < deadline) {
        if (point.querySelector('[data-export-ready="true"]')) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, readinessPollMs));
    }
    throw new Error("the container's exportable view never reported itself ready");
}

async function run(): Promise<void> {
    const containerId = String(route.params.id ?? "");
    const token = typeof route.query.token === "string" ? route.query.token : "";
    const format = (typeof route.query.format === "string" ? route.query.format : "pdf") as ExportFormat;
    if (!containerId || !token) {
        throw new Error("this page needs a container and a render token");
    }

    await adoptRenderToken(token);
    // The socket is the only way a CRDT document arrives, and nothing else on this route opens one:
    // the shell view is what normally does it, and the shell is not mounted here.
    void connection.connect();

    await ensurePluginsLoaded();
    const container = await ensureContainer(containerId);
    const registration = containerTypeFor(container.type);
    if (!registration) {
        throw new Error(`no installed plugin provides the container type "${container.type}"`);
    }
    if (!registration.impl.toExportable) {
        // A container type that has not implemented §5's export projection. Reported rather than
        // approximated with its ordinary view, which would put an editor in a PDF.
        throw new Error(`the container type "${container.type}" cannot be exported`);
    }

    const host = hostRef.value;
    if (!host) {
        throw new Error("the export page was torn down before it could mount anything");
    }

    // Its own shadow root, exactly as a tab would give it (ADR 0004): the plugin's stylesheet has
    // never been written to survive contact with anything else, and an export is no place to find out.
    const shadow = host.attachShadow({ mode: "open" });
    shadow.adoptedStyleSheets = [baseSheet, uiSheet, ...stylesheetsFor(registration.pluginId)];
    const point = document.createElement("div");
    point.className = "note-plugin-root";
    point.dataset.noteContainer = containerId;
    shadow.append(point);

    // `full`, not a fourth mode of its own: the export is the whole container rather than a card
    // inside somebody else's view, and `toExportable` is already the plugin's export-specific hook.
    const context = createContainerContext({
        pluginId: registration.pluginId,
        containerId,
        mode: "full",
        root: shadow
    });
    disposeContext = context.dispose;
    const view = await registration.impl.toExportable(context.ctx, format);

    const app = createApp(view, { ctx: context.ctx });
    app.config.errorHandler = (error, _instance, info) => {
        logger.error(`the exportable view of ${containerId} failed`, info, error);
        failure.value = describe(error);
    };
    instance = app;
    app.mount(point);

    await whenProjectionReady(point);
    ready.value = true;
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

onMounted(() => {
    void run().catch((error: unknown) => {
        logger.error("export render failed", error);
        failure.value = describe(error);
    });
});

onBeforeUnmount(() => {
    instance?.unmount();
    instance = undefined;
    disposeContext?.();
    disposeContext = undefined;
});
</script>

<template>
    <!--
        No shell around it, a white page and a fixed, page-like width: what this element contains is
        what ends up in the file, so its layout is the export's layout. The width is the A4 text
        column the render service prints at rather than the viewport, so a wide browser and a narrow
        one produce the same document.
    -->
    <div
        class="note-export"
        :data-export-ready="ready ? 'true' : 'false'"
        :data-export-error="failure"
        :data-export-container="String(route.params.id ?? '')"
    >
        <div ref="host" class="note-export-page" />
        <p v-if="failure" class="note-export-failure">{{ failure }}</p>
    </div>
</template>

<style>
/*
 * Unscoped on purpose: this view owns the whole document while it is mounted, and the page it is
 * rendering into is a sheet of paper rather than an application window. The background is set on
 * `html` as well because a PDF's margins are painted by the page box, not by this element.
 */
html:has(.note-export),
html:has(.note-export) body {
    background: #ffffff;
    color-scheme: light;
}

.note-export {
    display: block;
    min-height: 100vh;
    margin: 0 auto;
    padding: 0;
    background: #ffffff;
    color: #0a0a0a;

    /*
     * The light values of the few tokens a printed page actually reads, pinned here rather than left
     * to whatever `<html>` carries. Custom properties inherit *into* a shadow root, so this is also
     * what the plugin's own stylesheet resolves against — and an export that came out white on white
     * because the machine running Chromium preferred a dark theme would be a very quiet bug. The
     * render service asks for a light colour scheme as well; this is the half that does not depend on
     * the browser being configured correctly.
     */
    --background: #ffffff;
    --foreground: #0a0a0a;
    --muted-foreground: #4b5563;
    --border: #e5e7eb;
}

/*
 * The exportable projection, and the exact rectangle a PNG export is cropped to — the render service
 * photographs this element rather than the page around it. Hence the padding: without it a picture of
 * a note has its first line against the top edge.
 */
.note-export-page {
    display: block;
    max-width: 46rem;
    margin: 0 auto;
    padding: 1.25rem 1rem;
}

.note-export-failure {
    margin: 2rem auto;
    max-width: 46rem;
    font-family: var(--font-sans, system-ui), sans-serif;
    font-size: 0.875rem;
    color: #b91c1c;
}
</style>
