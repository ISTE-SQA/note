import { containerOf } from "../embeds.js";
import { EmbeddedContainer } from "./EmbeddedContainer.js";
import { Excalidraw, MainMenu, WelcomeScreen } from "@excalidraw/excalidraw";
import type { NonDeleted, ExcalidrawEmbeddableElement } from "@excalidraw/excalidraw/element/types";
import type { ExcalidrawImperativeAPI, ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types";
import { StrictMode, createElement, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { adoptEditorStyles } from "./styles.js";

/**
 * The one React component in this repository, and the boundary around it (ADR 0004).
 *
 * The shell is Vue and the editor is React. ADR 0004 anticipated exactly this — "a non-Vue plugin
 * wraps its own framework in one Vue component" — so React and Excalidraw are bundled *into this
 * plugin*, mounted into a plain element by `DrawingView.vue`, and never seen by anything else. There
 * is no React outside this directory, no props crossing the boundary as reactive objects, and nothing
 * on the other side that has to know either framework exists: `mountEditor` takes plain values and
 * returns plain functions.
 */

declare global {
    interface Window {
        EXCALIDRAW_ASSET_PATH?: string | string[];
    }
}

/**
 * Where the editor's fonts come from.
 *
 * Excalidraw loads its handwriting fonts at runtime and falls back to a public CDN when nobody says
 * otherwise — which `connect-src 'self'` (D4) refuses, correctly, and the text would render in a
 * fallback face. The files ship in this plugin's own assets (see `vite.config.ts`), and this points
 * the library at them relative to *this module's* URL, so the answer is the platform's asset proxy
 * whatever origin the plugin came from.
 *
 * Built by hand rather than with `new URL("./excalidraw/", import.meta.url)`, which the bundler reads
 * as a reference to an asset it should resolve at build time — and there is no such file then.
 */
window.EXCALIDRAW_ASSET_PATH = import.meta.url.replace(/[^/]+$/, "excalidraw/");

export interface EditorOptions {
    /** The scene as it stands in the CRDT, read once before mounting so there is no empty flash. */
    initialData: ExcalidrawInitialDataState;
    theme: "light" | "dark";
    /** View mode: a reader, or a drawing being shown rather than edited. */
    viewMode: boolean;
    /** The container's title — Excalidraw uses it as the name of anything exported from the menu. */
    name: string;
    onApi(api: ExcalidrawImperativeAPI): void;
    onPointerUpdate(payload: {
        pointer: { x: number; y: number; tool: "pointer" | "laser" };
        button: "up" | "down";
    }): void;
    /** A click on an element's link. Returning true means "handled" — the tab must not navigate. */
    onLinkOpen(link: string, event: Event): boolean;
    /** Mounts the container an embeddable element points at, into an element this plugin owns. */
    embedContainer(containerId: string, element: HTMLElement): Promise<() => void>;
}

export interface EditorHandle {
    setTheme(theme: "light" | "dark"): void;
    setViewMode(viewMode: boolean): void;
    setName(name: string): void;
    destroy(): void;
}

export function mountEditor(host: HTMLElement, options: EditorOptions): EditorHandle {
    let current = options;
    // Both roots, for the two halves of the interface: what is mounted here, and what Excalidraw
    // appends to `document.body` — its dialogs and its tooltip, which no shadow root's styles reach.
    adoptEditorStyles(document);
    const around = host.getRootNode();
    if (around instanceof ShadowRoot) {
        adoptEditorStyles(around);
    }
    const root: Root = createRoot(host);

    const draw = (): void => {
        root.render(createElement(StrictMode, null, createElement(Editor, current)));
    };

    draw();

    return {
        setTheme(theme) {
            if (theme !== current.theme) {
                current = { ...current, theme };
                draw();
            }
        },
        setViewMode(viewMode) {
            if (viewMode !== current.viewMode) {
                current = { ...current, viewMode };
                draw();
            }
        },
        setName(name) {
            if (name !== current.name) {
                current = { ...current, name };
                draw();
            }
        },
        destroy() {
            // Asynchronously, because React refuses to unmount a root while it is rendering — which
            // is exactly when this is called if the pane closed during a re-render.
            queueMicrotask(() => root.unmount());
        }
    };
}

function Editor(options: EditorOptions): JSX.Element {
    const renderEmbeddable = (element: NonDeleted<ExcalidrawEmbeddableElement>): JSX.Element | null => {
        const containerId = containerOf(element);
        return containerId
            ? createElement(EmbeddedContainer, { key: containerId, containerId, mount: options.embedContainer })
            : null;
    };

    return (
        <Excalidraw
            excalidrawAPI={options.onApi}
            initialData={options.initialData}
            theme={options.theme}
            viewModeEnabled={options.viewMode}
            name={options.name}
            langCode="en"
            // Every peer is a collaborator here, always: it is what makes Excalidraw draw the cursors
            // and the selection outlines it is handed through `updateScene`.
            isCollaborating
            autoFocus
            // The shell owns the window's keyboard (§2.4.4). Excalidraw listening on `document` would
            // take Delete and the tool shortcuts from whatever else is on screen.
            handleKeyboardGlobally={false}
            onPointerUpdate={options.onPointerUpdate}
            onLinkOpen={(element, event) => {
                if (element.link && options.onLinkOpen(element.link, event.detail.nativeEvent as unknown as Event)) {
                    event.preventDefault();
                }
            }}
            // Only ours. An arbitrary URL would be an iframe of another origin, which `frame-src
            // 'none'` forbids and which nothing in this product wants.
            validateEmbeddable={(link) => containerOf({ link }) !== undefined}
            renderEmbeddable={renderEmbeddable}
            aiEnabled={false}
            UIOptions={{
                canvasActions: {
                    // A drawing is saved continuously into a CRDT. Loading a file over it, or saving
                    // it to one, would be a second idea of where the truth is.
                    loadScene: false,
                    saveToActiveFile: false,
                    export: false,
                    saveAsImage: true,
                    clearCanvas: true,
                    changeViewBackgroundColor: true,
                    // The theme follows the product's, from the shell.
                    toggleTheme: false
                }
            }}
        >
            <MainMenu>
                <MainMenu.DefaultItems.SearchMenu />
                <MainMenu.DefaultItems.ChangeCanvasBackground />
                <MainMenu.DefaultItems.SaveAsImage />
                <MainMenu.Separator />
                <MainMenu.DefaultItems.ClearCanvas />
                <MainMenu.DefaultItems.Help />
            </MainMenu>
            <WelcomeScreen>
                <WelcomeScreen.Center>
                    <WelcomeScreen.Center.Heading>
                        Draw here — everyone with access sees it as you go.
                    </WelcomeScreen.Center.Heading>
                    <WelcomeScreen.Center.Menu>
                        <WelcomeScreen.Center.MenuItemHelp />
                    </WelcomeScreen.Center.Menu>
                </WelcomeScreen.Center>
                <WelcomeScreen.Hints.ToolbarHint />
                <WelcomeScreen.Hints.HelpHint />
            </WelcomeScreen>
        </Excalidraw>
    );
}
