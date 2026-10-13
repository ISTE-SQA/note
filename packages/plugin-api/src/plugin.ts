import type { CapabilityDeclaration, Container, ExportOffer, PermissionLevel, RenderMode } from "@note/protocol";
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
/**
 * A container **written into the body** of a message that is leaving the product, rather than attached
 * to it (ADR 0050).
 *
 * `html` is a fragment for a mail client, so it carries its own inline `style` and nothing else — no
 * class, no stylesheet, no script, no URL into this instance. `text` stands in the same place in the
 * plain-text alternative. A picture the fragment shows is named by `cid:` and listed in `files`, and
 * the sender attaches those bytes under that `Content-ID`.
 */
export interface MessagePart {
    html: string;
    text: string;
    files?: MessagePartFile[];
}

/** A blob of the container's own that its {@link MessagePart} refers to as `cid:<cid>`. */
export interface MessagePartFile {
    cid: string;
    blobId: string;
    filename: string;
    contentType: string;
}

/**
 * The page's offer to a type that is making its own bytes: *I can draw you first, if that helps.*
 *
 * It exists because there are two ways to have a file that is not a photograph. A calendar event
 * writes its iCalendar from its own fields and wants no DOM at all; a diagram's SVG is the picture
 * the layout engine painted, and the only way to have it is to have painted it.
 */
export interface ExportView {
    /**
     * Mounts the type's {@link ContainerTypeImpl.toExportable} and resolves with the shadow root it
     * went into, once it has reported itself ready — the same signal and the same timeout the render
     * service waits on.
     *
     * Called at most once; a second call resolves with the same root. Rejects when the type has no
     * exportable projection, or when that projection never reports itself ready.
     */
    mount(): Promise<ShadowRoot>;
}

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

/** One embedded container, as much of it as {@link ContainerTypeImpl.embedShape} is asked about. */
export interface EmbeddedInstance {
    /** The row itself, config and all — which for a file is the only thing that says what it holds. */
    container: Container;
    /**
     * Whether this one is filed **under the container it is embedded in**: made here, living here,
     * and shown nowhere else.
     *
     * False for the same container embedded a second time somewhere else, and false whenever the host
     * cannot tell — an embed in a surface that names no container of its own. Getting it wrong in that
     * direction draws the card, which is what everything had before any of this.
     */
    contained: boolean;
}

/** How a host frames one embedded instance. Every field falls back to the type's own answer. */
export interface EmbedShape {
    chrome?: "card" | "none";
    size?: "natural" | "measure" | "page";
    /**
     * Whether what this draws keeps its proportions.
     *
     * A picture does, and nothing else in the product does: a table given half the width is the same
     * table with narrower columns, and a page of a PDF is as tall as the page. Saying so lets a host
     * offer the resize a picture wants — from the bottom edge and the corner as well as the side,
     * with the other dimension derived — instead of the one a box wants.
     *
     * It is also a promise about how the drawing behaves when it is *given* a size: a type that says
     * yes must fill the width it is handed rather than sit at its own in the corner of it, or the
     * handle on its edge would be a handle attached to nothing. `--note-embed-inline-size` is how the
     * host hands one over; see `editor-document/src/editor/embed-resize.ts`.
     */
    keepsAspect?: boolean;
}

/** Something shared into Note from another app, as a type's `acceptShare` receives it. */
export interface SharedContent {
    /** The text, with the sharing app's subject above it where it gave one. May be empty. */
    text: string;
    /** The sharing app's subject on its own — a page's title, a mail's subject. */
    subject?: string;
    files: File[];
}

/** Where the share can be seen now, which the shell opens. */
export interface ShareResult {
    open?: string;
}

/**
 * Links a type opens **inside Note** rather than handing to the browser — a wiki's article URLs open
 * the mirrored page, a `mailto:` starts a new message (2026-10-13).
 *
 * Two halves, because the shell must decide on the click itself whether to keep a link: a click
 * handler that awaited a lookup before calling `preventDefault` would be too late to stop the
 * navigation. So `claims` is a pure reading of a container's row, which the shell asks of every
 * instance of the type ahead of time, and `open` is the slow half it calls once it has kept the click.
 */
export interface LinkHandler {
    /**
     * The prefixes of the links an instance answers for, from its row alone: an origin with its slash
     * (`https://wiki.example.org/`) or a scheme (`mailto:`). Empty when it answers for none.
     */
    claims(container: Container): string[];
    /**
     * Opens `url` from this instance, called headless with a context on it: the container to show, or
     * nothing when this one cannot after all (a page the wiki does not have, an address that is not
     * an article) — the shell then tries the next claimant and finally the browser.
     */
    open(url: string, ctx: ContainerContext): Promise<string | undefined>;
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
     * `page` means "I am part of the page, and the page's width is mine" — a citation in a sentence, a
     * reference badge. It is the answer for anything that also sets `embedChrome: "none"` *because it
     * is prose*: a cap with no card to explain it is a column of text that is narrower than the column
     * of text it is inside, for no reason a reader can see.
     *
     * **A type that draws a card does not want this**, however page-like what it draws is. The card's
     * border is drawn at the width it is given, so at the page's width it lands on the page's own
     * measure and the frame stops being a frame: the wiki's page asked for `page` and was a card the
     * exact width of the document quoting it. `measure` is the answer there, and the border is what
     * explains the narrowing.
     *
     * Whichever is chosen, the person reading has the last word: a width dragged onto one embed is
     * written into the document and overrides this (`EmbedRef.width`).
     */
    embedSize?: "natural" | "measure" | "page";
    /**
     * The same three questions asked about **this one instance**, when the type alone cannot answer
     * them.
     *
     * `embedChrome` and `embedSize` are properties of a *kind of thing*, and for most types that is
     * the whole story: a drawing is a drawing. A file is not. What a file container holds is decided
     * by whoever uploaded into it, and a screenshot pasted into a page is a different object from a
     * spreadsheet linked into one — the first is part of the page and wants nothing drawn around it,
     * the second is a file somewhere else and wants the card that says so.
     *
     * The same split `partOfPage` already documents, and the second half of it is the same fact:
     * **where this one is filed**. {@link EmbeddedInstance.contained} is the host's answer to that,
     * read off the page rather than inferred, because "the page it is on" is a fact about the DOM.
     *
     * Whatever is left out falls back to `embedChrome`, `embedSize` and "no". Returning nothing at all
     * is the same as leaving every field out, which is what a type says about an instance it has no
     * special opinion on.
     */
    embedShape?(instance: EmbeddedInstance): EmbedShape | undefined;
    /**
     * Whether a container of this type takes a **container dropped into its body**: dragging a
     * sidebar row onto an open document puts the container in the text where it landed, and onto a
     * workflow canvas puts a node there (ADR 0037).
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
     * Places something shared into Note from another app in this container — the half of the
     * manifest's `share` declaration that does the work. Called headless, with a context on the chosen
     * container; answers the container to open, which may be one it made (a draft, a new page).
     */
    acceptShare?(content: SharedContent, ctx: ContainerContext): Promise<ShareResult | void>;
    /**
     * Fills a container of this type that has just been made from a dropped file — the half of the
     * manifest's `imports` declaration that does the work.
     *
     * Called headless, with a context on the **new, empty** container: the shell has created it,
     * titled it after the file and will trash it again if this throws, keeping the file as a plain
     * `file` instead. So a file this type cannot read after all is a thing to throw on, not to half
     * write.
     */
    importFile?(file: File, ctx: ContainerContext): Promise<void>;
    /** Links this type opens inside Note; see {@link LinkHandler}. */
    links?: LinkHandler;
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
    /**
     * **What this container can be turned into**, best first (§5.2, D13).
     *
     * A function rather than a constant, and per container rather than per type, because for half the
     * interesting types the answer is not knowable in advance: a `file`'s best export is its own
     * content type, which is whatever somebody uploaded; a diagram that does not compile has no
     * vector form to offer today and will have one after the next keystroke.
     *
     * **The order is the preference.** `negotiateExport` walks this list and takes the first entry the
     * far end accepts, so an event putting `text/calendar` first is the whole of "an event mailed
     * anywhere goes as an appointment" — mail never learns what an event is, and RocketChat, which
     * takes pictures and not calendars, falls through to the next offer without anything having been
     * special-cased.
     *
     * Omitted means `renderedMimeTypes` — a PDF and a PNG of {@link toExportable} — which is the right
     * answer for every type whose export genuinely is a picture of how it looks, and is why a document
     * and a table implement nothing here.
     *
     * Each offer says who makes it. A `render` offer is the render service photographing or
     * paginating {@link toExportable}, and may only name a format Chromium has — `application/pdf` or
     * `image/png`. Anything else is a `type` offer and must be answered by {@link toExportBytes}. The
     * export page refuses a type that breaks either rule, with the type and the format in the message.
     */
    exportFormats?(ctx: ContainerContext): Promise<ExportOffer[]>;
    /**
     * Static, printable projection the render service photographs or paginates. Its layout **is** the
     * export's layout: a sheet of paper at a fixed width, with no editor, no chrome and no presence.
     */
    toExportable?(ctx: ContainerContext): Promise<Component>;
    /**
     * The bytes, for a format that is not a picture of anything (§5.2).
     *
     * An event *is* an iCalendar object, a diagram *is* an SVG, a file *is* its own bytes — and each
     * of those was previously exported as a photograph of a view of itself, which is a plausible file
     * that is not a copy of the thing. This is the door for the real answer.
     *
     * It runs **on the export page in the render service's browser**, not in the tab that asked, for
     * exactly D13's reason: an export must work with nobody watching, so a workflow that mails a
     * report and an agent that exports a diagram reach the same code a person's button does. A type
     * whose bytes need its layout engine therefore still has one.
     *
     * Called only for a MIME type this container's own {@link exportFormats} offered. Throwing is a
     * refusal and fails the job with the message — which is the honest answer for "this diagram has
     * not compiled", and better than an empty file.
     *
     * `view` is for the third case, which is neither of the other two: a format whose bytes **are**
     * what the browser drew. A HyLiMo diagram is laid out by a language server in a worker and painted
     * as an inline `<svg>`, fonts and all; its SVG export is that element, serialised. `view.mount()`
     * puts {@link toExportable} on the page and waits for it exactly as a render would, so there is
     * one layout path rather than a second one that could disagree with the first — and a type that
     * does not need a picture never calls it and never pays for one.
     */
    toExportBytes?(ctx: ContainerContext, mimeType: string, view: ExportView): Promise<Blob>;
    /**
     * **This container as part of a message body**, where the destination can carry one (ADR 0050).
     *
     * A mail is HTML, and some containers already are something HTML has: a table is a `<table>`, a
     * picture is an `<img>`. Exporting those meant a render job in the render service's browser and a
     * PDF or a file at the bottom of the mail, where the reader wanted the table in the sentence it
     * was written into. A type that answers here is written in place instead; one that answers
     * `undefined`, or implements nothing, is exported and attached exactly as before.
     *
     * Runs in the sending tab, not on the export page: it is a read of the container's own data, and
     * nothing about it needs a browser that is not already open. Only a composer asks — see
     * `exportEmbeds`' `inline` — so D13's "an export must work with nobody watching" is untouched.
     */
    toMessage?(ctx: ContainerContext): Promise<MessagePart | undefined>;
    actions?: ContainerAction[];
    capabilities?: Capability[];
}
