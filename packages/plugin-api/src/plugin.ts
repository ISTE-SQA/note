import type { CapabilityDeclaration, PermissionLevel, RenderMode } from "@note/protocol";
import type { Component } from "vue";
import type { ContainerContext, PluginContext } from "./context.js";
import type { ContainerNavigation } from "./navigation.js";
import type { ContainerSearchProvider } from "./search.js";

/**
 * What a frontend plugin exports (Note.md §2.3). The platform imports the plugin's ESM entry through
 * its own asset proxy and expects the module's default export to be a {@link NotePlugin}.
 *
 * Everything the plugin may do arrives through {@link PluginContext} or {@link ContainerContext}.
 * There is no ambient global, no `window.note`, and no import of the shell's internals — the contract
 * is this file, and a plugin that compiles against it keeps working when the shell is rewritten.
 */
export interface NotePlugin {
    /** Must equal the manifest's `id`; the loader refuses a mismatch. */
    id: string;
    containerTypes: ContainerTypeImpl[];
    /**
     * Surfaces this plugin draws that are **not** a container, by id (ADR 0052).
     *
     * A tab can hold one of these instead of a container, which is what the agent needed: the tab is
     * opened, the first message creates the conversation, and until then there is nothing to name. The
     * component is handed `{ ctx, tabId }` — a {@link PluginContext}, not a container's, because there
     * is no container — and reaches its tab through `ctx.ui.views`.
     *
     * The bar is the same as for a container type: if the thing has an id and outlives the tab, it is
     * a container and belongs in `containerTypes`. This is for the state *before* it does.
     */
    views?: Record<string, PluginView>;
    /** Rendered as this plugin's section in the settings dialog, in place of the generated form. */
    settingsComponent?: Component;
    /** Called once, after the module loads and before any container of its types is rendered. */
    activate?(ctx: PluginContext): void | Promise<void>;
    /** Called when the plugin is disabled or upgraded. Release timers, sockets, observers. */
    deactivate?(): void | Promise<void>;
}

/** One of {@link NotePlugin.views}. */
export interface PluginView {
    /**
     * Handed `{ ctx, tabId, active, view }`.
     *
     * A {@link PluginContext}, not a container's, because there is no container. `view` is the tab's
     * own {@link ViewStateApi} — what a container view gets as `ctx.view` — so a half-typed first
     * message survives the pane being split around it. `active` is whether this is the tab in front,
     * in the pane with the focus.
     */
    component: Component;
    /**
     * What the tab is called while it holds this view.
     *
     * The shell has no other way to name it. A tab showing a container is named after the container;
     * one showing a plugin's own surface is named after what the plugin says it is, and "New chat" is
     * a better answer than "New tab" for the same reason a blank page is a bad name for a
     * conversation about to start.
     */
    title: string;
    /** Lucide name for the tab's icon. Defaults to the compass the start page wears. */
    icon?: string;
    /**
     * Whether this view takes a **container dropped into its middle**, the way
     * {@link ContainerTypeImpl.acceptsEmbeds} says a container view does.
     *
     * The pane asks before it decides what its own body is for: a view that wants the middle keeps
     * it, and only a border strip splits the pane; a view that does not gives the whole body up, and
     * a drop anywhere in it opens a tab. The agent's draft wants it — a container dropped into a
     * conversation that has not started is the same reference it would be in one that has.
     */
    acceptsEmbeds?: boolean;
}

export type ExportFormat = "pdf" | "svg" | "png" | "html" | "markdown";

/** An entry in a slash-command list, a context menu, or the agent's tool catalogue. */
export interface ContainerAction {
    id: string;
    label: string;
    /** Lucide icon name. */
    icon?: string;
    /** Minimum permission on the container. Defaults to `edit` for anything that mutates. */
    requires?: PermissionLevel;
    /** Hidden rather than disabled when this returns false. */
    available?(ctx: ContainerContext): boolean | Promise<boolean>;
    run(ctx: ContainerContext): void | Promise<void>;
}

/**
 * A capability this container type provides to other plugins (§2.5). The declaration in the manifest
 * is what the platform advertises; this is the implementation it routes calls to.
 */
export interface Capability extends CapabilityDeclaration {
    invoke(args: unknown, ctx: ContainerContext): Promise<unknown>;
}

/** A child a plugin reports for the sidebar. May be a real container or a virtual one (a mail folder). */
export interface ContainerRef {
    id: string;
    type: string;
    title: string;
    icon?: string;
    hasChildren?: boolean;
}

export interface ContainerTypeImpl extends ContainerSearchProvider, ContainerNavigation {
    type: string;
    /**
     * The component mounted into the shadow root the platform creates for each instance. It receives
     * a single `ctx` prop of type {@link ContainerContext}; nothing else is injected.
     *
     * Optional, for the one case §2.3 describes: a **structural** type is a place rather than a thing,
     * the shell expands it instead of opening it, and one with nothing to say when embedded says
     * nothing by omitting this. A mail account and a chat server are both that shape — their whole
     * content is what is under them, and a pane titled after a folder with the folder's own contents
     * listed in it twice helps nobody.
     */
    render?(mode: RenderMode): Component;
    /**
     * Whether an instance of this type, embedded in a page, is **part of that page** (ADR 0084).
     *
     * The question this answers is the one `embedChrome` used to be asked by proxy: is this a block of
     * the page — made here, living here, and only a container because that is how concurrent editing
     * of a grid works — or a window onto something with a life of its own? A table is the first. An
     * embedded document is the second, and emphatically so: it is a page itself, with its own undo,
     * its own selection and its own drags (ADR 0083).
     *
     * What it decides is behaviour, not appearance. A block shares the page's **undo stack**, so
     * Ctrl-Z in the prose takes back the last thing typed in a cell if that is what happened last.
     *
     * **It is half the answer.** The type says what this kind of thing *can* be; where the instance is
     * filed says whether this one *is*. The same table embedded on a second page is a reference there,
     * with a life of its own, and joins nothing. The shell puts the two halves together.
     *
     * Defaults to `false`, and that direction is the safe one: a drawing has an undo stack of its own
     * and a citation points at an entry that lives elsewhere. A type that has said nothing should not
     * be swept into a page's undo by being embedded in one.
     */
    partOfPage?: boolean;
    /**
     * How a host frames this type when it is embedded. Defaults to `partOfPage ? "none" : "card"`.
     *
     * A card — a border, a corner radius, a title strip — says "this is a different container", which
     * is right for an embedded document or a file and wrong for anything that is part of the page it
     * is on. A table already looks like a table; putting it in a box makes it look like a screenshot
     * of one, and adds a second frame around content that has borders of its own.
     *
     * Hence the default, which is `partOfPage` reading out loud. It remains separately settable
     * because the two really are different questions: a citation is drawn without a card *because it
     * is prose*, and is not part of the page — it points at a bibliography entry somewhere else.
     *
     * `none` does not change how the instance behaves — it is mounted, live and editable either way.
     * It only tells the host not to draw around it.
     */
    embedChrome?: "card" | "none";
    /**
     * How wide this type wants to be when it is embedded. Defaults to `measure`.
     *
     * `measure` means "as wide as you can give me, within reason" — a drawing, a page of a PDF, an
     * embedded document. There is no width at which those are *finished*, so the host caps them at a
     * measure of its own rather than letting them run the width of a maximised window. It is the
     * default because it is the safe answer: a thing narrower than the cap keeps its own width.
     *
     * `natural` means "I know how wide I am": a calendar event is the size of an appointment, a table
     * is the size of its columns. Given the whole width they draw a small thing in the corner of a
     * large empty box, which is what an embedded appointment in a chat message looked like. Declaring
     * it is a promise that the type's *minimum* width is modest, because the host stops constraining
     * the width in order to ask; a type whose content cannot be made narrower should not.
     *
     * `page` means "I am part of the page, and the page's width is mine" — a wiki page rendered as the
     * document around it, a citation in a sentence. It is the answer for anything that also sets
     * `embedChrome: "none"` *because it is prose*: a cap with no card to explain it is a column of
     * text that is narrower than the column of text it is inside, for no reason a reader can see.
     *
     * Whichever is chosen, the person reading has the last word: a width dragged onto one embed is
     * written into the document and overrides this (`EmbedRef.width`).
     */
    embedSize?: "natural" | "measure" | "page";
    /**
     * Whether a container of this type takes a **container dropped into its body**: dragging a
     * sidebar row onto an open document puts the container in the text where it landed, and onto a
     * workflow canvas puts a node there (ADR 0056).
     *
     * Named for the first of those, and the question is the general one — *does the view underneath
     * want its own middle?* The shell reads it to decide what its pane does with such a drop. A type
     * that says yes keeps its middle for itself and only its border strip splits the pane; one that
     * does not gives the whole body to the pane, and a drop anywhere in it opens a tab. Either way
     * exactly one thing happens — a drop that both split the window and inserted an embed was doing
     * two people's work.
     */
    acceptsEmbeds?: boolean;
    /**
     * Children for the hierarchical sidebar. Async and incremental on purpose: expanding a mail
     * account must not block on fetching every folder. Omitted when SQL children are the whole story,
     * which is the case for anything whose children are real containers.
     */
    children?(ctx: ContainerContext): AsyncIterable<ContainerRef>;
    /**
     * Plain-text projection for the AI agent and the search index (Note.md §5).
     *
     * Required of a type this plugin **declared**, because nothing else can read a layout only it
     * understands. Omitted by one it merely `renders` — a platform type (ADR 0052) —
     * because the platform reads its own layout server-side and has answered
     * `GET /containers/:id/text` for it since ADR 0036. A projection here would be a second, worse
     * copy of one that already runs without a browser.
     */
    toText?(ctx: ContainerContext): Promise<string>;
    /** Static, printable projection used by the render service for PDF/SVG/PNG export. */
    toExportable?(ctx: ContainerContext, format: ExportFormat): Promise<Component>;
    actions?: ContainerAction[];
    capabilities?: Capability[];
}
