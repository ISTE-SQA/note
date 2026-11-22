// First, and it has to be first: it settles where Excalidraw's fonts come from before the
// library computes their sources. See `fonts.ts`.
import "./fonts.js";
import { containerOf } from "../lib/embeds.js";
import { CanvasBackground } from "./CanvasBackground.js";
import { EmbeddedContainer } from "./EmbeddedContainer.js";
import { Excalidraw, MainMenu, WelcomeScreen } from "@excalidraw/excalidraw";
import type { NonDeleted, ExcalidrawEmbeddableElement } from "@excalidraw/excalidraw/element/types";
import type {
    ExcalidrawImperativeAPI,
    ExcalidrawInitialDataState,
    ExcalidrawProps
} from "@excalidraw/excalidraw/types";
import { StrictMode, createElement, useState, type JSX } from "react";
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
    // The editor's own handle, kept here for {@link closeOnCanvas}. The caller gets it too.
    let api: ExcalidrawImperativeAPI | undefined;
    let current: EditorOptions = {
        ...options,
        onApi(instance) {
            api = instance;
            options.onApi(instance);
        }
    };
    // Both roots, for the two halves of the interface: what is mounted here, and what Excalidraw
    // appends to `document.body` — its dialogs and its tooltip, which no shadow root's styles reach.
    adoptEditorStyles(document);
    const around = host.getRootNode();
    const shadowHost = around instanceof ShadowRoot ? around.host : undefined;
    if (around instanceof ShadowRoot) {
        adoptEditorStyles(around);
        preventOutsideClick(around.host);
    }
    const root: Root = createRoot(host);
    const onPointerDown = (event: PointerEvent): void => closeOnCanvas(api, event);
    host.addEventListener("pointerdown", onPointerDown, true);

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
            host.removeEventListener("pointerdown", onPointerDown, true);
            shadowHost?.removeAttribute("data-prevent-outside-click");
            // Asynchronously, because React refuses to unmount a root while it is rendering — which
            // is exactly when this is called if the pane closed during a re-render.
            queueMicrotask(() => root.unmount());
        }
    };
}

/**
 * Why the editor's menus were dead to the mouse, and the one attribute that fixes all of them.
 *
 * Excalidraw closes a menu, a colour popover or the context menu when you press somewhere else, and
 * it finds out by listening for `pointerdown` **on the document** and asking whether the menu contains
 * `event.target`. Inside a shadow root that question has the wrong answer for every press: the DOM
 * retargets events crossing the boundary, so a listener on the document is told the target is the
 * shadow *host* — one element for the whole plugin, which no menu contains. Every press inside the
 * editor therefore read as a press outside it.
 *
 * The visible result was a menu that closed on `pointerdown`, which is *before* `mouseup`, so the
 * press never became a click on anything: the item under the cursor was already gone. Keyboard users
 * were fine, because Enter dispatches a click directly — which is exactly how this was reported
 * ("clicking does nothing, tab and enter works").
 *
 * Excalidraw has a way out of its own handler, meant for portalled UI: an ancestor carrying
 * `data-prevent-outside-click`. Marking the host with it makes every one of those handlers ignore
 * everything inside this plugin — and {@link mountEditor} then closes what is open when the press
 * really was on the canvas.
 */
function preventOutsideClick(shadowHost: Element): void {
    shadowHost.setAttribute("data-prevent-outside-click", "true");
}

/**
 * "Click away to close", which {@link preventOutsideClick} took away and this puts back: closes the
 * open menu or popup of `api`'s editor when `event` is a press on its canvas.
 *
 * Only a press on the canvas itself counts as away. A press on the toolbar, on an island or in
 * the menu is somebody using the interface, and closing what they have open under their finger is
 * the bug this whole pair of functions exists to undo.
 */
function closeOnCanvas(api: ExcalidrawImperativeAPI | undefined, event: PointerEvent): void {
    const onCanvas = event
        .composedPath()
        .some((node) => node instanceof HTMLElement && node.matches("canvas.excalidraw__canvas"));
    const state = api?.getAppState();
    if (!onCanvas || !api || !state || (!state.openMenu && !state.openPopup)) {
        return;
    }
    api.updateScene({ appState: { openMenu: null, openPopup: null } });
}

/** The editor's menu-bar canvas actions: what a CRDT-backed drawing offers and what it must not. */
const UI_OPTIONS: ExcalidrawProps["UIOptions"] = {
    canvasActions: {
        // A drawing is saved continuously into a CRDT. Loading a file over it, or saving
        // it to one, would be a second idea of where the truth is.
        loadScene: false,
        saveToActiveFile: false,
        export: false,
        saveAsImage: true,
        clearCanvas: true,
        // The canvas colour is this plugin's own control, in the menu below — see
        // `CanvasBackground.tsx`. This turns off the one it replaces, along with its
        // entry in the command palette.
        changeViewBackgroundColor: false,
        // The theme follows the product's, from the shell.
        toggleTheme: false
    }
};

/** The main menu, as a child of `<Excalidraw>`: the canvas colour only for somebody editing. */
function mainMenu(viewMode: boolean, api: ExcalidrawImperativeAPI | undefined): JSX.Element {
    return (
        <MainMenu>
            <MainMenu.DefaultItems.SearchMenu />
            {!viewMode && (
                <MainMenu.ItemCustom>
                    <CanvasBackground api={api} />
                </MainMenu.ItemCustom>
            )}
            <MainMenu.DefaultItems.SaveAsImage />
            <MainMenu.Separator />
            <MainMenu.DefaultItems.ClearCanvas />
            <MainMenu.DefaultItems.Help />
        </MainMenu>
    );
}

/** The empty canvas's greeting, as children of `<Excalidraw>`. */
function welcomeScreen(): JSX.Element {
    return (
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
    );
}

function Editor(options: EditorOptions): JSX.Element {
    // The editor's own handle on itself, for the one piece of chrome this plugin draws rather than
    // configures. It arrives a tick after the first render, which is why the control below tolerates
    // not having it yet.
    const [api, setApi] = useState<ExcalidrawImperativeAPI>();

    const renderEmbeddable = (element: NonDeleted<ExcalidrawEmbeddableElement>): JSX.Element | null => {
        const containerId = containerOf(element);
        return containerId
            ? createElement(EmbeddedContainer, { key: containerId, containerId, mount: options.embedContainer })
            : null;
    };

    return (
        <Excalidraw
            // Handed `null` when the editor goes away; nothing here keeps a handle past that.
            onExcalidrawAPI={(instance) => {
                if (!instance) {
                    return;
                }
                setApi(instance);
                options.onApi(instance);
            }}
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
            UIOptions={UI_OPTIONS}
        >
            {mainMenu(options.viewMode, api)}
            {welcomeScreen()}
        </Excalidraw>
    );
}
