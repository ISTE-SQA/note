<script setup lang="ts">
import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
import { stylesheetsFor } from "@/lib/plugin-stylesheets";
import { uiSheet } from "@/lib/ui-stylesheet";
import { adoptSession } from "@/state/auth";
import { ensureContainer } from "@/state/containers";
import { createContainerContext } from "@/state/plugins/context";
import { ensurePluginsLoaded } from "@/state/plugins/loader";
import { containerTypeFor, type RegisteredContainerType } from "@/state/plugins/registry";
import type { ContainerContext } from "@note/plugin-api";
import {
    DEFAULT_EXPORT_MIME_TYPE,
    defaultExportOffers,
    isRenderedMimeType,
    renderedMimeTypes,
    type AuthResult,
    type Container,
    type ExportOffer,
    type User
} from "@note/protocol";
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
 *
 * ## Two kinds of export, one page
 *
 * A picture is only the right answer for a type whose export **is** how it looks. An event is an
 * iCalendar object to every other system, a diagram is an SVG because that is what its layout engine
 * emitted, and a file is its own bytes — photographing any of those produces a plausible file that is
 * not a copy of the thing (§5.2).
 *
 * So this page does one of two things, and the container type decides which by what it offers. For a
 * MIME type the render service can make, it mounts `toExportable` and holds still. For anything else
 * it calls `toExportBytes` and puts the result on `window.noteExportBytes`, and the renderer carries
 * those bytes instead of taking a photograph.
 *
 * **It happens here rather than in the tab that asked**, and that is D13 restated rather than a
 * detail: an export must work with nobody watching, so a workflow that mails a report and an agent
 * that exports a diagram reach the same code a person's button does — including a type whose bytes
 * need its own layout engine, which has a browser here and would have none on a server.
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
 * the `@property` block and the theme are already in the root (ADR 0004). Without it an export gets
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
/**
 * The projection asked for a page the size of what it drew rather than a sheet of paper.
 *
 * A document is prose and belongs on A4: it flows, it wraps at a reading measure, it breaks across
 * pages. A table is none of those. It has a width of its own, and printing four rows on an A4 page
 * gave a PDF that was nine tenths white margin — and a table wider than the text column squeezed into
 * it. So a projection that has a size puts `data-export-page="fit"` on its root, this page stops
 * imposing the column, and the render service cuts the page to the rectangle (`renderer.ts`). The PNG
 * gets the same rectangle for free, since it photographs the same element.
 */
const fit = ref(false);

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
    // `adoptSession`, not `api.setSession`: the latter stores the token and nothing else, so the user
    // fetched on the line above went nowhere and every plugin drawing into an export saw
    // `ctx.platform.user` as three empty strings.
    adoptSession(result);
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

/** What the render service's URL asks for: container, render token and format; throws without the first two. */
function exportRequest(): { containerId: string; token: string; mimeType: string } {
    const containerId = String(route.params.id ?? "");
    const token = typeof route.query.token === "string" ? route.query.token : "";
    const mimeType = typeof route.query.type === "string" ? route.query.type : DEFAULT_EXPORT_MIME_TYPE;
    if (!containerId || !token) {
        throw new Error("this page needs a container and a render token");
    }
    return { containerId, token, mimeType };
}

/** Loads the plugins and the container, and the plugin that draws its type; throws when none does. */
async function loadExported(
    containerId: string
): Promise<{ container: Container; registration: RegisteredContainerType }> {
    await ensurePluginsLoaded();
    const container = await ensureContainer(containerId);
    const registration = containerTypeFor(container.type);
    if (!registration) {
        throw new Error(`no installed plugin provides the container type "${container.type}"`);
    }
    return { container, registration };
}

/** Gives `host` the plugin's own shadow root and the element its projection mounts on. */
function attachExportRoot(
    host: HTMLElement,
    pluginId: string,
    containerId: string
): { shadow: ShadowRoot; point: HTMLDivElement } {
    // Its own shadow root, exactly as a tab would give it (ADR 0004): the plugin's stylesheet has
    // never been written to survive contact with anything else, and an export is no place to find out.
    const shadow = host.attachShadow({ mode: "open" });
    shadow.adoptedStyleSheets = [baseSheet, uiSheet, ...stylesheetsFor(pluginId)];
    const point = document.createElement("div");
    point.className = "note-plugin-root";
    point.dataset.noteContainer = containerId;
    shadow.append(point);
    return { shadow, point };
}

/** The offer of `type` for `mimeType`; throws when there is none, or a rendered one the service cannot make. */
function chosenOffer(type: string, offers: readonly ExportOffer[], mimeType: string): ExportOffer {
    const offer = offers.find((candidate) => candidate.mimeType === mimeType);
    if (!offer) {
        // Asked for something this container does not offer. The check lives here rather than on the
        // route that queued the job because this is the first place in the system with the type's own
        // bundle loaded — a server has never run one (§5.2).
        throw new Error(
            `"${type}" cannot be exported as ${mimeType}` +
                (offers.length > 0 ? `; it offers ${offers.map((entry) => entry.mimeType).join(", ")}` : "")
        );
    }
    if (offer.via === "render" && !isRenderedMimeType(mimeType)) {
        // The type offered a format it said the render service would make, and the render service has
        // two: a screenshot and a print. Caught here, where the plugin's own name is in hand, rather
        // than as a refusal from a process that only knows a job id.
        throw new Error(
            `"${type}" offers ${mimeType} as a rendered format; the render service only makes ${renderedMimeTypes.join(" and ")}`
        );
    }
    return offer;
}

/** Puts the type's own bytes for `mimeType` on `window.noteExportBytes`; throws when it cannot make them. */
async function exportTypeBytes(
    registration: RegisteredContainerType,
    ctx: ContainerContext,
    mimeType: string,
    mount: () => Promise<ShadowRoot>
): Promise<void> {
    if (!registration.impl.toExportBytes) {
        throw new Error(`the container type "${registration.type}" offers ${mimeType} and cannot produce it`);
    }
    // The bytes rather than a photograph of them. Nothing is mounted unless the type asks — so a
    // 40 MB attachment is not a screenshot of its first page, and an appointment is an appointment.
    const blob = await registration.impl.toExportBytes(ctx, mimeType, { mount });
    (window as unknown as { noteExportBytes?: string }).noteExportBytes = await base64Of(blob);
}

async function run(): Promise<void> {
    const { containerId, token, mimeType } = exportRequest();

    await adoptRenderToken(token);
    // The socket is the only way a CRDT document arrives, and nothing else on this route opens one:
    // the shell view is what normally does it, and the shell is not mounted here.
    void connection.connect();

    const { container, registration } = await loadExported(containerId);
    const host = hostRef.value;
    if (!host) {
        throw new Error("the export page was torn down before it could mount anything");
    }

    const { shadow, point } = attachExportRoot(host, registration.pluginId, containerId);

    // `full`, not a fourth mode of its own: the export is the whole container rather than a card
    // inside somebody else's view, and `toExportable` is already the plugin's export-specific hook.
    const context = createContainerContext({
        pluginId: registration.pluginId,
        containerId,
        mode: "full",
        root: shadow
    });
    disposeContext = context.dispose;

    // The type's own answer about **this container**, not about its type — a file offers whatever was
    // uploaded, and a diagram that has not compiled offers no vector form today. Absent means a print
    // and a picture, which is the right answer for everything whose export is how it looks, and is why
    // a document and a table declare nothing.
    const offers = (await registration.impl.exportFormats?.(context.ctx)) ?? defaultExportOffers;
    const offer = chosenOffer(container.type, offers, mimeType);

    /**
     * Mounts the type's printable projection and waits for it — the same work for both kinds of
     * export, which is why it is one function and not two nearly identical blocks. A type making its
     * own bytes calls it through {@link ExportView} only if the picture is what it needs.
     */
    let mounted: Promise<ShadowRoot> | undefined;
    const mount = (): Promise<ShadowRoot> => {
        mounted ??= (async () => {
            if (!registration.impl.toExportable) {
                // A container type that has not implemented §5's export projection. Reported rather
                // than approximated with its ordinary view, which would put an editor in a PDF.
                throw new Error(`the container type "${container.type}" cannot be exported`);
            }
            const view = await registration.impl.toExportable(context.ctx);
            const app = createApp(view, { ctx: context.ctx });
            app.config.errorHandler = (error, _instance, info) => {
                logger.error(`the exportable view of ${containerId} failed`, info, error);
                failure.value = describe(error);
            };
            instance = app;
            app.mount(point);
            await whenProjectionReady(point);
            // The projection's own root only. A document embedding a table must stay a document on
            // A4; the table inside it saying "fit" is about the table.
            fit.value = point.firstElementChild?.matches('[data-export-page="fit"]') ?? false;
            return shadow;
        })();
        return mounted;
    };

    if (offer.via === "type") {
        await exportTypeBytes(registration, context.ctx, mimeType, mount);
        ready.value = true;
        return;
    }

    await mount();
    ready.value = true;
}

/**
 * The blob as base64, which is what crosses into the render service.
 *
 * Chunked rather than `String.fromCharCode(...bytes)`: spreading a megabyte into an argument list
 * overflows the call stack, and the size at which it starts to is a property of the engine rather
 * than of anything a test would pick. `FileReader` would also work and would be async for no reason
 * here — the bytes are already in memory.
 */
async function base64Of(blob: Blob): Promise<string> {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    const chunk = 0x8000;
    for (let at = 0; at < bytes.length; at += chunk) {
        binary += String.fromCharCode(...bytes.subarray(at, at + chunk));
    }
    return btoa(binary);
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
        one produce the same document — unless the projection asked to be its own size (`fit`).
    -->
    <div
        class="note-export"
        :data-export-ready="ready ? 'true' : 'false'"
        :data-export-error="failure"
        :data-export-container="String(route.params.id ?? '')"
        :data-export-page="fit ? 'fit' : undefined"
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

/*
 * A projection with a size of its own (see `fit`): as wide as it is and no wider, and not stretched to
 * the viewport's height, so the rectangle the render service measures is the content's.
 */
.note-export[data-export-page="fit"] {
    min-height: 0;
}

.note-export[data-export-page="fit"] .note-export-page {
    width: max-content;
    max-width: none;
    margin: 0;
}

.note-export-failure {
    margin: 2rem auto;
    max-width: 46rem;
    font-family: var(--font-sans, system-ui), sans-serif;
    font-size: 0.875rem;
    color: #b91c1c;
}
</style>
