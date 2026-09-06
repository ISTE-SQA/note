import { RemoteRedoAction, RemoteUndoAction, TransactionalAction } from "@hylimo/diagram-protocol";
import { createContainer, Toolbox, TYPES } from "@hylimo/diagram-ui";
import type { Container } from "inversify";
import type { Action } from "sprotty-protocol";
import type { SModelElementImpl, SModelRootImpl, ViewerOptions } from "sprotty";
import { ModelViewer, overrideViewerOptions } from "sprotty";

/**
 * Sprotty, in a shadow root.
 *
 * Every plugin instance in Note is mounted into its own shadow root (Note.md §2.4.1), and sprotty was
 * written for a page. It half knows about shadow DOM — `ViewerOptions.shadowRoot` names a *host*
 * element whose `shadowRoot` the model viewer looks the canvas up in — and the half it knows is one
 * level deep. Four lookups reach for `document`, and each one fails silently and differently:
 *
 * - **Nothing is drawn at all, where a diagram is embedded in a page.** The viewer resolves that host
 *   with `document.getElementById`, and a plugin embedded in another plugin is *two* boundaries down:
 *   its host is in the embedder's shadow root, which the document cannot see into. In a tab the same
 *   code works, which is what makes this the expensive one — the feature looks finished and is
 *   invisible in the place it was built for. All that reaches the console is sprotty's own
 *   `element not in DOM`, at a log level nothing turns on.
 * - **The toolbox never appears.** `AbstractUIExtension.initialize` finds the canvas with
 *   `document.getElementById` and logs a warning nobody reads when it does not.
 * - **Dragging an element does nothing.** `ElementFinder.findElementAtPoint` uses
 *   `document.elementFromPoint`, which by specification answers with the shadow *host* — so the walk
 *   up from it never reaches a model element, and every pointer-captured move is a silent no-op.
 * - **Keyboard shortcuts are dead until something else takes focus.** `MouseTool` focuses the
 *   clicked element by id through `document`, so clicking the canvas does not focus it, and undo,
 *   redo and fit-to-screen are bound to a canvas that never has the keyboard.
 *
 * All four are answered here, in the one place a container is made, rather than by a fork of sprotty
 * or a subclass per feature: three are instance methods that can be replaced, and the fourth is a
 * listener. Sprotty is bundled *into this plugin* — only Vue, Loro and reka-ui are shared with the
 * shell — so nothing outside these containers is affected.
 */

/** The parts of sprotty's UI extension base class this file has to stand in for. */
interface UiExtensionInternals {
    initialize(): boolean;
    id(): string;
    containerClass(): string;
    initializeContents(container: HTMLElement): void;
    containerElement: HTMLElement | undefined;
    options: ViewerOptions;
}

/**
 * `ElementFinder`, which `@hylimo/diagram-ui` binds but does not export.
 *
 * Reached through its DI symbol and described here rather than imported, which is the more robust of
 * the two anyway: this is the shape the patch depends on, so a change to it is a type error here
 * rather than a behaviour change nobody notices.
 */
interface ElementFinderLike {
    findElementByDOMElement(model: SModelRootImpl, element: Element): SModelElementImpl | undefined;
    findElementAtPoint(model: SModelRootImpl, clientX: number, clientY: number): SModelElementImpl | undefined;
}

let instances = 0;

export interface ShadowCanvas {
    /** The inversify container. Bind the model source into it, then resolve the action dispatcher. */
    readonly container: Container;
    /** The id the placeholder element in the template must carry. */
    readonly widgetId: string;
    /** Wires up focus-on-click. Call with the element the canvas is drawn inside. */
    attach(wrapper: HTMLElement): () => void;
}

/**
 * A sprotty container that renders into `root`, and the id its placeholder element must have.
 *
 * `ViewerOptions.shadowRoot` is an id, so this makes one up rather than naming the shell's host: it
 * is never put on an element, and {@link patchViewer} is what answers it. Naming the host would be
 * both a field of somebody else's element to claim and a lie in the embedded case, where the document
 * cannot reach that host however it is named.
 */
export function createShadowCanvas(root: ShadowRoot, options: { readonly: boolean }): ShadowCanvas {
    const index = instances++;
    const widgetId = `hylimo-canvas-${index}`;
    const rootKey = `hylimo-root-${index}`;

    const container = createContainer(widgetId);
    overrideViewerOptions(container, { shadowRoot: rootKey });
    patchViewer(container, root, rootKey);
    patchToolbox(container, root);
    patchElementFinder(container, root);
    if (options.readonly) {
        lock(container);
    }

    return {
        container,
        widgetId,
        attach(wrapper: HTMLElement): () => void {
            /**
             * `pointerdown` rather than `click`, so a drag that ends outside the canvas has still
             * focused it — which is most drags, and every one that ends on the toolbox.
             *
             * **`:scope > svg`, and the direct child is the whole of it.** A bare `querySelector`
             * finds the *first* `<svg>` under the widget, and the first one is a lucide icon on a
             * toolbox button: the toolbox is inserted as the base div's `firstChild`
             * ({@link patchToolbox}), so it precedes the canvas in document order. An icon carries no
             * `tabindex`, so `focus()` on it did nothing at all — silently, since focusing an
             * unfocusable element is not an error. Every canvas in the product was therefore
             * unfocusable by pointer, and with it every keyboard shortcut sprotty binds to the
             * canvas: undo, redo and fit-to-screen over the picture did nothing until something else
             * had taken the keyboard. It is the same trap `src/index.ts` documents for the SVG
             * export, which exported a 271-byte chevron for the same reason.
             *
             * A press that *starts* in the toolbox is left alone. The panel's search box focuses
             * itself the moment it is inserted (`@hylimo/diagram-ui`, `views/item.ts`), and a handler
             * that took the keyboard back on every press would make a field nobody could click into.
             * A drag that *ends* on the toolbox began on the canvas and has already focused it, which
             * is the case this listener was written for.
             */
            const focus = (event: PointerEvent): void => {
                if ((event.target as Element | null)?.closest(".toolbox-wrapper") != null) {
                    return;
                }
                root.getElementById(widgetId)?.querySelector<SVGSVGElement>(":scope > svg")?.focus();
            };
            wrapper.addEventListener("pointerdown", focus);
            return () => wrapper.removeEventListener("pointerdown", focus);
        }
    };
}

/**
 * A canvas somebody may look at and not change.
 *
 * Sprotty has the seam for this — every action goes through `IDiagramLocker` — and using it is much
 * better than the two alternatives. Not mounting the canvas would hide a diagram from the people
 * most likely to be reading one; letting it dispatch and having the *platform* refuse the write
 * would be a box that moves under the pointer and springs back a second later, having taught the
 * person nothing except that the product is broken.
 *
 * Three kinds are blocked and everything else is allowed, deliberately: panning, zooming, selecting
 * and opening the toolbox are all things a reader wants and none of them write.
 */
function lock(container: Container): void {
    const blocked = new Set<string>([TransactionalAction.KIND, RemoteUndoAction.KIND, RemoteRedoAction.KIND]);
    container.rebind(TYPES.IDiagramLocker).toConstantValue({
        isAllowed: (action: Action) => !blocked.has(action.kind)
    });
}

/**
 * The canvas itself, found in the shadow root it is actually in.
 *
 * The lookup is `document.getElementById(options.shadowRoot)?.shadowRoot`, and the root wanted here
 * is already in hand — so for the duration of that one synchronous call, the document is asked to
 * answer for this canvas's key with something that has the right `shadowRoot` on it. Everything else
 * `update` does is upstream's, unchanged, including the branches that copy classes onto the canvas
 * and the patching after the first render.
 *
 * Deliberately narrower than the alternatives. Re-stating `update` here would duplicate snabbdom
 * patching, class copying and focus restoration in a plugin, for the sake of one line in the middle
 * of it; leaving a proxy element in `document.body` per canvas would be a lie that outlives the call
 * and has to be cleaned up. This lasts exactly as long as `update` runs, restores in a `finally`, and
 * delegates every id but this one.
 */
function patchViewer(container: Container, root: ShadowRoot, rootKey: string): void {
    const viewer = container.get(ModelViewer);
    const update = viewer.update.bind(viewer);
    viewer.update = (model, cause): void => {
        const find = document.getElementById.bind(document);
        document.getElementById = (id: string): HTMLElement | null =>
            id === rootKey ? ({ shadowRoot: root } as unknown as HTMLElement) : find(id);
        try {
            update(model, cause);
        } finally {
            document.getElementById = find;
        }
    };
}

/**
 * The toolbox, mounted into the shadow root instead of the document.
 *
 * A faithful re-statement of `AbstractUIExtension.initialize` with its two lookups moved. It stays
 * *lazy* — sprotty calls it on the first `show` — because that is the only moment at which the
 * element it inserts into exists: the viewer replaces the placeholder from the template with one of
 * its own the first time it renders, so anything inserted before that is thrown away with it.
 */
function patchToolbox(container: Container, root: ShadowRoot): void {
    const toolbox = container.get(Toolbox) as unknown as UiExtensionInternals;
    toolbox.initialize = (): boolean => {
        const baseDiv = root.getElementById(toolbox.options.baseDiv);
        if (baseDiv === null) {
            return false;
        }
        const id = `${baseDiv.id}_${toolbox.id()}`;
        let element = root.getElementById(id) as HTMLElement | null;
        if (element === null) {
            element = document.createElement("div");
            element.id = id;
            element.classList.add(toolbox.containerClass());
        }
        toolbox.containerElement = element;
        toolbox.initializeContents(element);
        baseDiv.insertBefore(element, baseDiv.firstChild);
        return true;
    };
}

/** Hit-testing through the shadow root, the only tree that can see the canvas's own elements. */
function patchElementFinder(container: Container, root: ShadowRoot): void {
    const finder = container.get<ElementFinderLike>(TYPES.ElementFinder);
    finder.findElementAtPoint = (model, clientX, clientY) => {
        const element = root.elementFromPoint(clientX, clientY);
        return element !== null ? finder.findElementByDOMElement(model, element) : undefined;
    };
}
