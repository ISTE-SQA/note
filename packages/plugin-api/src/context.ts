import type {
    Blob as BlobRecord,
    BlobSafety,
    ChildrenSort,
    Container,
    ContainerPage,
    CreateContainerRequest,
    ExportOffer,
    PermissionLevel,
    RenderMode,
    SortDirection,
    UpstreamHit
} from "@note/protocol";
import type { LoroDoc } from "loro-crdt";
import type { Component, Ref } from "vue";
import type { MessagePart } from "./plugin.js";

/**
 * The platform surface a plugin sees. Two scopes:
 *
 * - {@link PluginContext} is handed to `activate` once and is about the plugin as a whole.
 * - {@link ContainerContext} is handed to every rendered instance and is about one container.
 *
 * `loro-crdt` appears here as a *type* only. A plugin must never import it at runtime: the shell owns
 * the single WASM instance and hands the document over through {@link DocumentHandle}, so two copies
 * of the runtime can never disagree about a peer id.
 */

export interface PlatformInfo {
    /** Platform version, for plugins that want to feature-detect rather than guess. */
    version: string;
    /** `light` or `dark`, reactive. Design tokens are inherited into the shadow root either way. */
    theme: Ref<"light" | "dark">;
    locale: string;
    /**
     * The signed-in user. Present so a plugin can label what it publishes about us — a collaborative
     * cursor needs a name and a stable id to pick a colour from. It is not an authorisation hint:
     * every permission question is answered by the server.
     */
    user: { id: string; displayName: string; email: string };
}

/**
 * One container found by {@link ContainerApi.search}: enough to list it, and the id to do something
 * with.
 *
 * Named for what it is rather than for the act of searching, because `ContainerSearchHit` is now the
 * search **panel**'s row (`search.ts`) and the two are different things — this one is always a whole
 * container, that one may be a place inside one.
 */
export interface FoundContainer {
    id: string;
    type: string;
    title: string;
}

export interface ContainerApi {
    get(id: string): Promise<Container>;
    /**
     * One level of children, keyset-paged.
     *
     * `query` narrows the level to the titles that contain it, **on the server**, so it means the same
     * thing whether the caller has taken one page or all of them. A listing that filtered the page in
     * hand would search only as far as somebody had scrolled, and say nothing about the rest.
     *
     * `sort` and `dir` are the same bargain in the other direction: an order applied to the page in
     * hand would put the whole folder in the order of its first five hundred rows. Omitted means the
     * tree's own order, ascending, which is what a level was before either existed.
     */
    children(
        id: string,
        options?: {
            after?: string;
            limit?: number;
            query?: string;
            sort?: ChildrenSort;
            dir?: SortDirection;
            /** Only children of this type. An older server answers every child; filter as well. */
            type?: string;
        }
    ): Promise<ContainerPage>;
    /**
     * The markdown a container holds, read once — as opposed to {@link PluginContext.document}, which
     * opens it live over the socket.
     *
     * For text this plugin is not going to edit and nobody else is going to type into: a mirrored
     * message, a rendered preview, a quotation. A transcript that opened a live document per message
     * would hold one subscription per line of a conversation, all of them waiting for an edit that can
     * only ever arrive from the mirror that wrote them.
     *
     * Empty for a container whose content is not markdown — the platform knows one CRDT layout and
     * says nothing about the others rather than guessing.
     */
    content(id: string): Promise<string>;
    /**
     * The same, for everything about to be drawn — one request, whatever the count.
     *
     * A page of a transcript is forty messages, and forty calls to {@link content} is forty round
     * trips and forty permission checks to put one screen up. That is what "opening a chat room is
     * slow" measured, and it is why anything drawing a *list* of mirrored text should reach for this
     * instead. Ids the caller may not read are missing from the map rather than empty in it.
     */
    contents(ids: readonly string[]): Promise<Map<string, string>>;
    /**
     * The **containers** for a list of ids, in one request (ADR 0059).
     *
     * For a caller that holds ids and needs the rows behind them, which is what drawing a search
     * result list is: a hit carries a title, a path and a snippet, and a plugin drawing its own row —
     * a chat message as a face and a time, a mail as a sender and a date — needs the container. One
     * `get` per row is a round trip per row for one screen.
     *
     * An id this user may not read is **missing from the map** rather than an error, exactly as it is
     * missing from a listing of children.
     */
    many(ids: readonly string[]): Promise<Map<string, Container>>;
    create(
        request: Pick<CreateContainerRequest, "type" | "parentId"> & Partial<CreateContainerRequest>
    ): Promise<Container>;
    update(
        id: string,
        patch: { title?: string; icon?: string | null; config?: Record<string, unknown> | null }
    ): Promise<Container>;
    move(id: string, request: { parentId: string | null; index?: number }): Promise<Container>;
    /** Soft: the container and everything under it go to the trash, where they can be restored. */
    remove(id: string): Promise<void>;
    /**
     * Full-text search across everything the *user* may read, scoped by type where a plugin only
     * wants its own. The platform's index and the platform's ACL, so a plugin cannot see further
     * through this than the person using it can.
     *
     * It exists for the pickers plugins build inline — a slash command that finds a container while
     * you type has to search from inside the editor, and the alternative is `ui.pickContainer`, which
     * is a modal and stops what you were doing.
     */
    search(
        query: string,
        options?: {
            types?: string[];
            limit?: number;
            /** Only this container and what is beneath it — a mail folder searching its own mail. */
            container?: string;
            /** Abandons the request. A box that searches as you type passes one per keystroke. */
            signal?: AbortSignal;
        }
    ): Promise<FoundContainer[]>;
    /**
     * What the **upstream** behind a container has, past what has been mirrored (ADR 0062).
     *
     * A different question from {@link search}, and the difference is the whole of why it is a
     * separate method. That one reads the platform's index — this instance, ranked, already
     * ACL-checked, and instant. This one is a network call to somebody else's server, made by *this
     * plugin's own service*, with their idea of relevance and their rate limits.
     *
     * It only answers for a container whose type this plugin owns and whose service implements
     * `container.search`; anything else is a `bad_request`, because "nothing to ask" and "asked and
     * found nothing" must not look the same.
     *
     * **Pass the signal.** A search box that reaches somebody else's mail server on every keystroke
     * is a denial-of-service attempt with good intentions. The panel debounces and aborts; a provider
     * that drops the signal turns both of those off.
     *
     * A hit is **not a container** — see {@link UpstreamHit} — until {@link mirror} is asked to make
     * one.
     */
    searchUpstream(
        containerId: string,
        query: string,
        options?: { limit?: number; signal?: AbortSignal }
    ): Promise<{ hits: UpstreamHit[]; truncated: boolean }>;
    /**
     * Makes one upstream thing a real container, and answers with what to open (ADR 0062).
     *
     * `locator` is the one from the hit, unchanged and uninspected — it means whatever this plugin's
     * service meant by it.
     *
     * Needs `edit` on the container being mirrored into, where {@link searchUpstream} needs only
     * `view`: this **writes**, and a person who may read a mailbox but not change it may not cause a
     * mail to be filed in it. Rejects when the thing has gone upstream since the search, which is a
     * case worth showing where the click was rather than opening a container that is not there.
     */
    mirror(containerId: string, locator: unknown, upstreamId?: string): Promise<string>;
    /**
     * Whether `containerId` may embed `targetId` without closing a loop — ask before writing an embed.
     *
     * An embed mounts what it points at, so a chain of them that comes back round has no bottom: the
     * renderer keeps mounting containers until the tab gives up. The platform answers from the embed
     * graph, which spans containers this plugin has never loaded and may not be allowed to read.
     *
     * A **link** needs no such question and never fails one. It renders as a badge and mounts nothing,
     * so it may point anywhere — including back at the document it sits in — which is what makes it
     * the right thing to fall back to when this answers false.
     */
    canEmbed(containerId: string, targetId: string): Promise<boolean>;
    /**
     * Fires for any container the user can see, not only this plugin's types.
     *
     * **The change is already in this window when the listener runs** (ADR 0103). A nudge says only
     * that *something* about a container changed, so the only thing to do with one is to look — and
     * looking means {@link ContainerApi.get}, {@link ContainerApi.children} or `ctx.container`, all
     * of which read the copy the server pushes. So the row lands first and this fires behind it, and
     * a plugin that re-reads on a nudge reads the state the change produced rather than the one it
     * replaced. It did not always: the two were sent side by side, the nudge won by a couple of
     * milliseconds, and the chat rail went on showing an unread badge for a room the reader had just
     * opened until the page was reloaded.
     *
     * **Every read here is answered once, by whoever holds the data** (ADR 0135) — the desktop app's
     * copy when it has the answer in full, the server otherwise — and this is how a plugin hears that
     * the answer has moved. Besides the row changes (`created`, `updated`, `moved`, `deleted`, …) it
     * fires with `change: "content"` when a container's **text** changed: a service wrote a mail body
     * or a chat message, or somebody typed in a page. That is the moment to read {@link content} or
     * {@link contents} again, for what is on screen — there is no second answer and no need to poll.
     */
    onChanged(listener: (event: { containerId: string; parentId: string | null; change: string }) => void): () => void;
}

export interface BlobUploadOptions {
    /** What a container holding several blobs means by this one. Defaults to `content`. */
    role?: string;
    /**
     * Ingested content is unsafe until a human says otherwise (§3.4). A person picking a file in this
     * browser *is* a human saying otherwise, so this defaults to `safe`; a plugin that stores bytes
     * nobody chose — a mail attachment, a fetched mirror — passes `unsafe`.
     */
    safety?: BlobSafety;
    /** Called while the bytes are on their way to the platform. Absent for a deduplicated upload. */
    onProgress?(progress: { loaded: number; total: number }): void;
    signal?: AbortSignal;
}

/**
 * Bytes in object storage (§3.4, §7.2, ADR 0005), as much of them as a plugin is allowed to know.
 *
 * Every method names the container the blob is being reached through, because that is the thing the
 * ACL guard understands: deduplication means one object can belong to a mail attachment and to
 * somebody else's file container at the same time, so a blob has no permissions of its own.
 *
 * There is deliberately no way to obtain an S3 credential or a bucket URL from here, because there is
 * no such thing to obtain: every byte enters and leaves through the platform, so `connect-src 'self'`
 * and `img-src 'self'` hold with nothing named in them (ADR 0005).
 */
export interface BlobApi {
    /**
     * The upload of ADR 0005 as one call, for bytes of any kind — a picture, a video, a PDF, a mail's
     * attachment. Resolves once the bytes are **held**, and the id it resolves with is final and safe
     * to reference at once (ADR 0227):
     *
     * - In a browser, held means the platform has hashed them on their way to storage and agreed they
     *   are what was promised; `status` is `ready`.
     * - In the desktop and Android apps, held means **this machine** has them: the app keeps the
     *   bytes, answers at once, and delivers them to the server from its outbox — across a restart,
     *   and whenever there is a network. `status` is `pending` until then. Reading them back
     *   ({@link get}, {@link bytes}, {@link contentUrl}) works immediately, from the machine.
     *
     * Nothing has to wait for the server copy by hand. A plugin call or a render that names the blob —
     * by its id, or by the container it was stored through — is held by the app until the bytes are
     * delivered, so a service on the server that reads them finds them there. Name it in the call.
     */
    upload(containerId: string, file: File, options?: BlobUploadOptions): Promise<BlobRecord>;
    /** Every blob referenced by a container, in the order the platform stores the references. */
    list(containerId: string): Promise<BlobRecord[]>;
    get(blobId: string, containerId: string): Promise<BlobRecord>;
    /**
     * The URL the bytes are served from — on the platform's own origin, always (ADR 0005).
     *
     * Usable directly as an `<img src>`, an `<a href download>` or a `<video src>`: a browser sends
     * the media cookie with those, and the platform streams the object through after the same ACL
     * check every other read goes through. There is no bucket URL to be had here or anywhere else.
     *
     * The one place it does not work is the render service's browser, which holds a render token
     * rather than a session — an export that needs the bytes reads them with {@link bytes}.
     */
    contentUrl(blobId: string, containerId: string, options?: { download?: boolean }): string;
    /**
     * The bytes themselves. A plugin cannot fetch {@link contentUrl} with `fetch` itself — the access
     * token lives in the shell and never crosses into plugin code, and the media cookie is only sent
     * on requests the *browser* originates — so anything that needs to *parse* a blob rather than hand
     * it to an element (a PDF renderer, above all) asks for it here.
     */
    bytes(blobId: string, containerId: string, options?: { signal?: AbortSignal }): Promise<ArrayBuffer>;
    /**
     * The container these bytes are an **export of**, or `null` when they are not one — or when the
     * caller may not read it, which answers the same way on purpose.
     *
     * For the round trip (§7.7, ADR 0025). A container put into a message leaves this product as a
     * rendered file; the copy that comes back through the mirror is the same bytes and therefore the
     * same blob, still carrying the `export` reference the render wrote. So a mirrored attachment can
     * be drawn as the diagram, the table or the document it was made from — without a marker in the
     * message text, and without sending anybody outside a link to an instance they cannot open.
     */
    exportedFrom(blobId: string, containerId: string): Promise<string | null>;
    /**
     * The safe/unsafe override (§3.4). The flag travels with the bytes rather than with the container,
     * so marking a file safe marks it safe everywhere those exact bytes appear — which is the intended
     * meaning of "I have looked at this".
     */
    setSafety(blobId: string, containerId: string, safety: BlobSafety): Promise<BlobRecord>;
}

/**
 * Rendering a container to a file (D13, ADR 0006).
 *
 * A plugin asks; a headless browser somewhere else does the work, and what comes back is a blob in
 * the platform's own storage — reachable through {@link BlobApi} like any other, and never a file in
 * this tab's memory. That is the shape the platform already had, and it is the right one here: an
 * export is minutes of work in the worst case, and a browser tab is the wrong place to wait.
 *
 * It exists for the thing that keeps coming up in the integrations: a table, a diagram, a whole
 * document has to leave this product for somewhere that cannot render it — a chat message, a mail —
 * and the honest way to send it is as a picture of itself with a link back to the real thing (§7.6,
 * §7.7).
 */
export interface ExportApi {
    /**
     * What `containerId` can be turned into, best first (§5.2).
     *
     * Asked of the container's own type, which is the only thing that knows — and asked *per
     * container*, not per type, because the answer is not a constant: a file offers its own content
     * type, and a diagram that has not compiled has no vector form to offer. A caller with an
     * embedded container of a type it has never heard of gets a usable answer here without importing
     * anything, which is the same shape {@link CapabilityRegistry} has and for the same reason.
     *
     * Every type can be printed, so the list is never empty for a type that is installed. It **is**
     * empty for one that is not — a container whose plugin is missing cannot be exported, and saying
     * so here is better than a job that fails a minute later in another process.
     */
    formatsFor(containerId: string): Promise<ExportOffer[]>;

    /**
     * `containerId` written into a message body, when its type can be (`ContainerTypeImpl.toMessage`).
     *
     * `undefined` means "attach me instead": the type has no such form, or its plugin is not installed.
     * Answered in this tab, like {@link formatsFor}, and never a job.
     */
    messagePartFor(containerId: string): Promise<MessagePart | undefined>;

    /**
     * Exports `containerId` and resolves once the file is stored, with the blob to reach it by.
     *
     * `mimeType` must be one of {@link formatsFor}'s offers; anything else fails the job with the
     * type's own refusal. Omitted means the first offer — the type's own preference, which is the
     * answer a caller with no opinion wants.
     *
     * Rejects if the export fails or if `timeoutMs` passes first — the job carries on server-side in
     * that case, which is a feature: the file is still produced and still referenced by the container.
     */
    render(
        containerId: string,
        options?: { mimeType?: string; timeoutMs?: number; signal?: AbortSignal }
    ): Promise<{ blobId: string; contentType: string }>;
}

/**
 * A live CRDT document. `doc` is a real Loro document already synchronised with the server; local
 * mutations are picked up automatically and shipped over the platform's socket. There is no `save`,
 * and there is deliberately no way to resolve a conflict by hand (Note.md D3).
 */
export interface DocumentHandle {
    readonly containerId: string;
    readonly doc: LoroDoc;
    /** Resolves once the initial snapshot has been applied. */
    readonly ready: Promise<void>;
    /** Fires after remote updates land, so a view that is not Loro-reactive can re-read. */
    onRemoteUpdate(listener: () => void): () => void;
    /** Presence for this document — cursors, selections. Opaque to the platform. */
    presence: PresenceHandle;
}

export interface PresenceHandle {
    publish(state: Record<string, unknown>): void;
    readonly peers: Ref<PresencePeer[]>;
}

export interface PresencePeer {
    clientId: string;
    userId: string;
    displayName: string;
    state: Record<string, unknown>;
}

export interface CapabilityHandle {
    name: string;
    /** The plugin that provides it, for logging and for the settings UI. */
    providerId: string;
    invoke(args: unknown): Promise<unknown>;
}

/**
 * Cross-plugin calls (§2.5). Resolution goes through the platform rather than an import, so a missing
 * provider is a `undefined` to handle rather than a module that fails to load, and every call is
 * logged with both plugin ids.
 */
export interface CapabilityRegistry {
    /**
     * The provider of `name`, or `undefined`. For the capabilities that have one answer: there is one
     * thing "read this invitation" can mean, and the first plugin to claim it is the one that does it.
     */
    get(name: string): Promise<CapabilityHandle | undefined>;
    /**
     * **Every** provider of `name`, in registration order.
     *
     * Some questions are the sum of who can answer them. "Which people do you know?" is one: the chat
     * plugin knows the people on its servers, mail knows who has written to you, and a caller that
     * took only the first would be showing half an address book with no way to tell which half. The
     * caller merges what comes back — the platform will not pretend to know when two plugins mean the
     * same person.
     */
    all(name: string): Promise<CapabilityHandle[]>;
    list(): Promise<string[]>;
}

export interface CommandRegistry {
    /**
     * Adds an entry to the command palette. `keys` declares the shortcut the plugin consumes; the
     * shell keeps global shortcuts on the capture phase regardless (§2.4.4).
     */
    register(command: {
        id: string;
        label: string;
        icon?: string;
        keys?: string[];
        run(): void | Promise<void>;
    }): () => void;
}

export interface SettingsApi {
    /** This plugin's instance settings, validated against the manifest schema. Reactive. */
    readonly values: Ref<Record<string, unknown>>;
    set(values: Record<string, unknown>): Promise<void>;
    /**
     * The signed-in user's own settings for this plugin, from the manifest's `settings.userSchema`.
     * Reactive, and disjoint from {@link values}: the installation's answer and this person's answer
     * are different questions, never a default and an override.
     *
     * A *frontend* has these because it runs as that user. A **service** does not: it acts across
     * users, so it must ask for a given user's settings through the plugin API and be told, rather
     * than holding everybody's.
     */
    readonly userValues: Ref<Record<string, unknown>>;
    setUser(values: Record<string, unknown>): Promise<void>;
}

/** One picture the shell can show at the size of the window. See {@link UiApi.previewImage}. */
export interface PreviewableImage {
    /** Anything an `<img src>` takes: a platform URL, a `blob:` the plugin made, a `data:` URI. */
    src: string;
    alt?: string;
    /** A line under the picture — a filename, a sender, a caption. */
    caption?: string;
    /**
     * The container this picture *is*, when it is one. The viewer offers to open it, which is how
     * somebody gets from a thumbnail in a chat to the file's own view, its size and its download.
     */
    containerId?: string;
}

export interface UiApi {
    toast(message: string, options?: { description?: string; kind?: "info" | "success" | "warning" | "error" }): void;
    confirm(question: string, options?: { description?: string; confirmLabel?: string }): Promise<boolean>;
    /**
     * Opens a container in the shell — a tab today, a pane once the layout engine lands.
     *
     * `replace` puts it in the place of the view this plugin is being drawn in, instead of beside it.
     * For the case where the thing on screen has *become* something else: answering a mail that was
     * sitting on its own in a folder makes it a conversation (§7.6), so the message the reader was
     * looking at is now one level inside the thing they should be looking at. Opened as a new tab,
     * the old one stays behind showing the same mail under a second copy of the same title.
     *
     * Ignored where there is no view to replace — an embed, an export, a screenshot — which open as
     * they always did.
     *
     * **An ancestor may capture this** (ADR 0028). A type that declares `openCapture` is an
     * application over everything beneath it, so asking for a chat message opens the chat client with
     * that room and that message showing, rather than one mirrored message on its own. That is what a
     * plugin almost always wants: an embed, a chip, a citation, a "go to the event this came from" are
     * all *navigation*, and navigation should land where a person can act.
     *
     * `exact` turns it off, for the one case where the caller **is** the application: a chat client
     * putting a room out into a tab of its own because its pane is too narrow to split is not asking
     * to be reopened at that room, it is asking for the room. Pass it when the target is inside the
     * container this plugin is already drawing.
     *
     * **The tab is a temporary one** (ADR 0028) — the italic tab a single click in the sidebar opens,
     * which the next such open replaces — because a click on something inside a page is a glance at
     * it. `permanent` is for the opens that are not: an "Open in a tab" button, and a container the
     * plugin has just created for the reader to work in.
     */
    open(containerId: string, options?: { replace?: boolean; exact?: boolean; permanent?: boolean }): void;
    /**
     * Tells the shell **this view went a step inside itself**, and returns the way to take that back.
     *
     * For a view that arranges itself by the room it has: a mail client too narrow for a list beside
     * the conversation shows the conversation *instead of* the list, with a back arrow of its own. The
     * shell cannot see that anything happened — the same container is on screen — so without this
     * `Alt+←` and a mouse's back button would do nothing. `go` is what back does; call the returned
     * function as soon as the step stops applying (the conversation was closed some other way, the
     * pane widened into two columns). Steps stack and back takes the newest. `label` is where back
     * leads — "Inbox".
     *
     * Only a view in a tab is heard; elsewhere this is a no-op. Optional, because a shell older than
     * the plugin has none.
     */
    backStep?(label: string, go: () => void): () => void;
    /**
     * The containers this view is presenting **inside itself**, besides its own — the room a chat
     * client has open, the thread a mailbox is showing. Replaces what was said before; an empty list
     * takes it back.
     *
     * The shell can see which tab is in front and nothing past it, so without this a chat message's
     * notification could not tell that its room was already on screen (read-when-opened, and a desktop
     * notification about something being looked at). Only a view in a tab is heard: an embed or an
     * export is not a place anybody reads a notification's subject in. Optional, because a shell older
     * than the plugin has no such thing.
     */
    showing?(containerIds: readonly string[]): void;
    /**
     * Renders another container inline, in the `embed` mode of the container contract (§5), into an
     * element the caller owns. Resolves to a disposer.
     *
     * The shell does the mounting rather than handing back a component, because the callers are
     * imperative: a CodeMirror widget and, later, a table cell. It is also the only way an embed can
     * cross plugins — a document embedding a diagram must not need to know the diagram plugin exists.
     *
     * A container the user may not read renders as a placeholder here. That decision belongs to the
     * shell precisely so it can be made without telling the plugin anything, including the title
     * (§3.3).
     */
    embed(
        containerId: string,
        element: HTMLElement,
        options?: {
            mode?: RenderMode;
            /**
             * Whether the shell draws its caption card around the embed. Defaults to whatever the
             * embedded type asks for (`ContainerTypeImpl.embedChrome`), which is the right answer
             * almost everywhere and is why this is rarely passed.
             *
             * `"none"` is for a host that has **already drawn the caption itself** — the mail reader
             * puts the conversation's subject in the same strip as its own close and open-in-a-tab
             * controls, and the shell's caption underneath it was the subject a second time, in a
             * second bar, directly below the first.
             *
             * It is a request about chrome and nothing else: the embed is mounted, isolated and
             * permission-checked identically either way.
             */
            chrome?: "card" | "none";
            /**
             * Whether the card carries its caption strip — the icon, the title, the type and the path.
             * On by default, and only worth turning off with the card left on.
             *
             * The two are not the same request, which is why this is not a third value of `chrome`.
             * The card is a *frame*: it says where the embedded thing begins and ends, and a quoted
             * message needs one as much as any other embed. The caption is a *label*, and a label is
             * only worth its line when the reader could not otherwise tell what they are looking at.
             *
             * A chat quoting a message from the same room is the case where they could: the title of
             * a message container is its own text, so the strip repeated the first line of the quote
             * and then named the room the reader is sitting in. Thirty-one pixels to say nothing —
             * and, worse, the only thing on the card that could be clicked, so the box itself was
             * inert. A host that turns this off is taking on both jobs: saying what the embed is, and
             * offering the way in.
             */
            caption?: boolean;
            /**
             * Mount it as a reading surface: no edit controls, whatever the user's permission on the
             * container itself.
             *
             * Set by a host that is *itself* read-only — rendered markdown, an export — because the
             * embedded container has no way to know what it is inside. Without it a table embedded in
             * a document being read offered grips, an add-row button and editable cells, on a page
             * where nothing else could be touched.
             *
             * This is a clamp, never a grant: a reader still cannot edit a container they may not
             * edit, and editing an embed means opening it.
             */
            readonly?: boolean;
            /**
             * The container whose **text** this embed is written in, when that is not the container
             * the view is drawing.
             *
             * It answers ADR 0011's question — is the embedded thing filed where it is shown? — for a
             * view that draws other containers' content inline. A room draws its messages, a mail
             * thread its mails and the draft under them; a picture pasted into one of those is filed
             * under the *message*, while the nearest container the page knows about is the room, so
             * without this it wore the file's card and caption like something quoted from elsewhere.
             *
             * Absent, the shell asks the page, which is right for a view drawing its own container.
             */
            within?: string;
        }
    ): Promise<() => void>;
    /**
     * Asks the user to choose a container, resolving to its id or `null` if they cancelled.
     *
     * The picker is the shell's because only the shell has the tree, the search index and the user's
     * permissions. A plugin that built its own would show containers the user cannot open.
     */
    pickContainer(options?: { title?: string; types?: string[] }): Promise<string | null>;
    /**
     * Asks the user to choose a lucide icon, resolving to its name — `null` if they chose "no icon",
     * and `undefined` if they cancelled.
     *
     * Three outcomes and not two, deliberately: "clear it" and "leave it alone" are different
     * answers, and a caller that treats a cancel as a clear wipes an icon somebody pressed Escape
     * over.
     *
     * The grid is the shell's because the icon set is: the shell loads lucide once, into a chunk
     * every glyph in the product shares, and it is the only thing that knows which of the sixteen
     * hundred names resolve. A plugin's own grid would bundle them a second time, or offer a
     * shortlist that the icon somebody wanted is not on.
     *
     * Resolve the name with {@link UiApi.icon} to draw it.
     */
    pickIcon(options?: { icon?: string | null; subject?: string }): Promise<string | null | undefined>;
    /**
     * Labels one of the plugin's own elements with the shell's tooltip, and returns the detacher.
     *
     * **In a template, write `data-tip="Close"` instead** (ADR 0018) — the shell watches for it through
     * shadow roots and needs no wiring at all, and `data-tip-side` moves the label. This one is for
     * elements a plugin builds by hand, and for a label that changes.
     *
     * Either way it is the shell's, because the alternative is `title`, and a native browser tooltip in
     * an application that has a designed one is immediately recognisable as a control somebody forgot
     * about. The shell draws it in its own DOM, where it cannot be clipped by the plugin's scroll
     * containers — a table's column menu button lives inside a horizontal scroller, and a label drawn
     * beside it would be cut off at the edge of the grid.
     *
     * `label` may be a ref so that a control whose meaning changes — "Column 3" after a move — does
     * not have to be re-attached.
     *
     * A tooltip is a convenience, not a name: give the control an `aria-label` as well. This one is
     * outside the plugin's tree and cannot be pointed at with `aria-describedby`.
     */
    tooltip(
        element: HTMLElement,
        label: string | Ref<string>,
        options?: { side?: "top" | "bottom" | "left" | "right" }
    ): () => void;
    /**
     * Shows a picture at the size of the window, over everything (§3.3).
     *
     * The viewer is the shell's for the same reason the tooltip is: a plugin is mounted *inside* a
     * pane, so the biggest thing it can draw is that pane — with the sidebar, the tab strip and the
     * other pane still around it, and its own scroll containers clipping the picture. A photograph in
     * a chat message and a photograph in a mail should also open the same way, and they cannot if each
     * plugin brings its own.
     *
     * Pass several images and it is a gallery: the arrow keys step through them, which is what makes
     * a mail with eight screenshots readable without closing and reopening eight times. `index` says
     * which one was clicked.
     *
     * **In rendered markdown and in the editor, this is already wired** — an `<img>` in either
     * dispatches `note:preview-image`, which the shell listens for through shadow roots. This one is
     * for pictures a plugin draws itself: a chat attachment, a file's thumbnail, a mail's inline part.
     */
    previewImage(images: PreviewableImage | PreviewableImage[], options?: { index?: number }): void;
    /**
     * The glyph the shell draws for a container, as a component to render: `<component :is="…" />`.
     *
     * A plugin that lists *other people's* container types cannot answer this itself. The name is
     * three layers deep — the container's own icon, this user's override for the type, the type's
     * default from its manifest — and only the first of those is on the container; the other two live
     * in the shell's registry and this user's settings. Resolving the name to a drawing needs lucide,
     * and a plugin that imported it for a name it only learns at runtime would bundle all ~1600 icons
     * rather than the handful it can see in its own source.
     *
     * So the shell answers, from the same chain and the same set the sidebar row uses: a folder
     * somebody put a `sparkles` on is that folder in the tree and in the directory's listing. The
     * component is the shell's, which is safe because there is one Vue runtime in the page (ADR 0004);
     * it takes a `class` like any other element, and it re-resolves on its own when the icon chunk
     * lands, so it may be called straight from a template.
     */
    containerIcon(container: { type: string; icon?: string | null }): Component;
    /**
     * A lucide glyph by name, as a component to render: `<component :is="…" />`.
     *
     * {@link containerIcon} answers "what does the shell draw for this container"; this answers "draw
     * me a `bell`". A plugin that names its own icons in its own source can import them and should —
     * this is for the ones it learns at runtime, out of a catalogue the server sent: the workflow
     * picker draws thirty step types whose icons arrive with the templates, and importing lucide to
     * resolve a string would bundle all ~1600 of them.
     *
     * Unknown names get the shell's fallback rather than nothing, so a catalogue that names an icon
     * this version has never heard of still draws a row.
     */
    icon(name: string | null | undefined): Component;
    /**
     * Puts a round button in the **bottom right corner of the panes**, over whatever is open, and
     * returns the removal.
     *
     * That corner is the shell's — it floats above every pane, it is where the eye ends up, and it is
     * where a product puts the one thing it wants within reach from anywhere. The agent's button has
     * always been there. It could not be a plugin's until now, and that is the whole of why the chat
     * had to be built into the shell: not its authority, which is the *server's* problem, but a
     * button.
     *
     * Buttons stack upward in registration order, above anything a plugin has {@link reserve}d, so a
     * composer's Send stays clickable. Keep the count to one or two — a column of floating circles is
     * a toolbar that has escaped.
     */
    corner(button: CornerButton): () => void;
    /** This plugin's own tabs, for the surfaces it draws that are not a container (ADR 0052). */
    readonly views: PluginViewApi;
    /**
     * Every container the person has open right now, in the view group on screen.
     *
     * "What am I looking at" is a question a plugin cannot answer for itself — the tabs are the
     * shell's — and it is exactly the question the agent asks before every turn: a conversation is
     * *about* whatever is on the other half of the window (§8.1), and that is read at send time
     * rather than held, because tabs open and close between one question and the next.
     *
     * Ids only, in the order the panes are laid out, deduplicated. Nothing about permission is
     * implied: they are ids the *user* has open, and whatever is done with them is checked the way
     * everything else is.
     */
    openContainers(): string[];
    /** What is being dragged across the page. */
    readonly drag: DragApi;
    /**
     * "Do not float anything over this." Returns the release.
     *
     * The shell draws chrome on top of the panes — today the agent's button in the bottom right
     * corner, tomorrow whatever else earns a corner — and a plugin has no way of knowing where it is
     * or how big it is. It does know which of *its own* elements must stay clickable: a composer's
     * Send button, a canvas's help button, a viewer's page controls.
     *
     * So the plugin points at the element and the shell measures it, on every layout change, and moves
     * its own chrome out of the way. Which means the reservation is exact rather than a guess: a
     * composer with a `max-inline-size` reserves the box it actually occupies, and the corner beside it
     * stays the shell's to use.
     *
     * The previous arrangement was the reverse — `--note-inset-bottom-end`, a variable the shell set
     * and every plugin padded itself by — and it made each plugin pay for a button it cannot see, in
     * a corner it might not have been using.
     */
    reserve(element: HTMLElement): () => void;
}

/**
 * The drag in flight, for a plugin that is a drop target (§2.3, ADR 0012).
 *
 * A `drop` handler can read the payload out of the event; a `dragover` handler **cannot** — browsers
 * hide `dataTransfer.getData` outside the drop itself, which is precisely when a target has to decide
 * whether to light up. So the shell keeps what it started, and this is the reading of it.
 *
 * A plugin that drags something *out* needs no API: it writes `CONTAINER_DRAG_TYPE` from
 * `@note/protocol` onto the event, and the shell reads it like any other.
 */
export interface DragApi {
    /**
     * What is on the pointer, or `undefined`. Reactive, so a target can light up while the drag is
     * still moving.
     */
    readonly active: Ref<{ containerId: string | null } | undefined>;
    /**
     * Says the drag is over, for a plugin that has handled the drop itself.
     *
     * The shell also clears on `dragend`, which a completed drop does not always fire — a drop
     * handler that stops propagation is the usual reason — and a drag that is over but still
     * "active" leaves every other target in the page lit up.
     */
    end(): void;
}

/**
 * A tab holding one of this plugin's named views (ADR 0052).
 *
 * Some things a plugin draws are not a container and cannot be, because the container does not exist
 * yet. A conversation is the case that needed this: the agent's tab is opened, and the *first message*
 * is what creates the chat — so between those two moments there is a surface with nothing behind it.
 *
 * The tab is an ordinary tab. It is reordered, moved between panes, closed and restored like every
 * other, and the shell stores which view it holds in the layout, so it comes back after a reload. When
 * the container does come into existence the plugin calls {@link PluginViewApi.setContainer} and the
 * same tab becomes a container view, without moving.
 */
export interface PluginViewTab {
    tabId: string;
    /** The container that tab has been given, or `null` while it is still the plugin's own view. */
    containerId: string | null;
    /** Whether it is the tab in front of its pane. A tab behind another is open but not on screen. */
    visible: boolean;
}

export interface PluginViewApi {
    /**
     * Opens the tab for `viewId`, or brings it forward if the group already has one.
     *
     * `placement: "column"` asks for a pane of its own at the right-hand edge of the layout, beside
     * everything that is open rather than over it — which is what a conversation about what you are
     * reading needs (§8.1, §6.3). The shell decides whether there is room: in a window too narrow for
     * both it is a tab in the pane that is already there, and that decision is the shell's because
     * only the shell knows how wide the panes are.
     *
     * `containerId` opens it **holding** that container — one call for "show this conversation where
     * the agent is", rather than an open and a {@link setContainer} after it. On a phone the view
     * with no container is a screen rather than a tab, and the container is what makes the tab, so
     * the two-step form put the empty screen up for one frame before the tab replaced it.
     */
    open(
        viewId: string,
        options?: { placement?: "tab" | "column"; containerId?: string }
    ): Promise<PluginViewTab | undefined>;
    /** The tab holding this view in the group on screen, reactive, or `undefined` if there is none. */
    tab(viewId: string): Ref<PluginViewTab | undefined>;
    /**
     * Puts a container into that tab, or takes it out again — `null` puts the plugin's own view back.
     *
     * Both directions matter: the first message of a conversation turns the draft into a chat, and
     * *new chat* turns it back, in place. Neither opens or closes anything, which is what makes the
     * agent's tab feel like one tab rather than a series of them.
     *
     * On a phone the view with no container is a screen (the shell's `MobileView`): a container
     * opens as a tab of its own and brings the page forward, and `null` puts the screen up.
     */
    setContainer(viewId: string, containerId: string | null): void;
}

/**
 * One button floating over the panes. See {@link UiApi.corner}.
 */
export interface CornerButton {
    /** Stable, for the shell to key on and for a test to find (`data-testid="corner-<id>"`). */
    id: string;
    /** A lucide name, resolved the way {@link UiApi.icon} resolves one. */
    icon: string;
    /** The accessible name, and the tooltip. A ref, because the meaning may change with the state. */
    label: string | Ref<string>;
    /**
     * While this is true the button is not drawn.
     *
     * For the one thing a floating button is bad at: leading where you already are. The agent's
     * button hides over a blank chat and stays over a finished one, where it means "a new
     * conversation" instead.
     */
    hidden?: Ref<boolean>;
    onSelect(): void;
}

/**
 * The typed, versioned bus between shell and container instance (§2.4.4). It is in-page today; the
 * shape is chosen so the transport can become `postMessage` without touching a plugin.
 */
export interface ShellEventMap {
    "container.renamed": { containerId: string; title: string };
    "container.deleted": { containerId: string };
    /**
     * Somebody vouched for these bytes, or took the vouching back (§3.4, {@link BlobApi.setSafety}).
     *
     * The flag lives on the blob row rather than on a container, so nothing in the sync channel
     * carries it: a view that has fetched the row once holds an answer that never changes again. That
     * is one view too few, because the *same blob* is on screen in more than one place at a time —
     * the file's own pane, its card in the document that embeds it, the attachment strip of the
     * message it arrived on. Marking a picture safe in one of them left every other one still
     * refusing to draw it, with no way to tell that the answer had moved except closing the tab.
     *
     * So the shell says so, to every container instance in the window, the moment the platform
     * agrees. It names the **blob** and not the container for the same reason the flag does: a
     * judgement about bytes is a judgement everywhere those bytes appear.
     */
    "blob.safetyChanged": { blobId: string; safety: BlobSafety };
    "shell.themeChanged": { theme: "light" | "dark" };
    /**
     * The platform's socket came up — on load, and after every drop.
     *
     * A plugin holding state that arrives by **push** has a gap the shell does not: the push only
     * reaches sockets that were listening when it happened, so a laptop that slept through one, or a
     * tab restored an hour later, holds a list that is quietly wrong with nothing to say so. The shell
     * closes its own gaps by refetching here; this is how a plugin closes the same one.
     *
     * Not the whole connection state, on purpose. "It is down" is the shell's to draw — one banner for
     * the page, not eleven — and a plugin that rendered its own would be racing it.
     */
    "shell.reconnected": Record<string, never>;
    "shell.beforeUnload": Record<string, never>;
}

export interface EventBus {
    readonly protocolVersion: number;
    on<K extends keyof ShellEventMap>(event: K, listener: (payload: ShellEventMap[K]) => void): () => void;
    emit<K extends keyof ShellEventMap>(event: K, payload: ShellEventMap[K]): void;
}

export interface PluginLogger {
    debug(message: string, data?: Record<string, unknown>): void;
    info(message: string, data?: Record<string, unknown>): void;
    warn(message: string, data?: Record<string, unknown>): void;
    error(message: string, data?: Record<string, unknown>): void;
}

/**
 * The platform's own API, for a plugin that draws a platform feature (ADR 0052).
 *
 * Most of what a plugin needs is a shape the API already has — containers, blobs, search, its own
 * service. A few things are not: a workflow's catalogue of steps and its run history are the
 * platform's routes, because the runner behind them is the platform's, and the canvas that draws them
 * has to read them.
 *
 * The request is made **by the shell, as the signed-in user**: the access token never crosses into
 * plugin code, and the server answers with the same `requirePermission` guard as for a click in the
 * shell's own UI. What the plugin gains is not authority — a frontend plugin already has the user's
 * (§2.4.3) — but reach, and the reach is declared: `platform.api` in the manifest lists the path
 * prefixes, and anything outside them is refused here rather than sent.
 */
/**
 * Whether the window can reach the server — the shell's one answer, shared with every plugin.
 *
 * Three values rather than a boolean, because "not connected" covers two situations that deserve
 * opposite treatment: the moment after a deploy or a resumed laptop, which resolves itself in under a
 * second, and a network that is gone. Only the second is worth taking a control away for.
 */
export type Reachability = "online" | "connecting" | "offline";

export interface CoreApi {
    /**
     * Whether this window can reach the server, as the shell's own single answer.
     *
     * A plugin needs this because most of what a plugin does is talk to its service, and until now
     * there was no way to ask before trying. The failure that produces is not an error message, it is
     * a button that looks ordinary, does nothing anybody can see, and reports "that did not happen" —
     * the platform cannot tell a service that refused from a service it could not reach, so a plugin
     * that guesses guesses wrong.
     *
     * The three states are the shell's, not the socket's: `connecting` is a moment's gap and is
     * deliberately **not** offline, because a control that greys out on every reconnect is one people
     * learn to work around. Disable on `offline`.
     *
     * What this does **not** decide is whether an action may be *queued*. That is the manifest's
     * `deferrable` list, and {@link CoreApi.rpc} already applies it — a deferred send resolves rather
     * than rejecting, and says so (ADR 0042). So a composer stays usable offline while a refresh
     * button does not, and neither plugin has to know why.
     */
    readonly reachability: Readonly<Ref<Reachability>>;
    /**
     * `GET` unless `method` says otherwise. Resolves with the parsed body, rejects on any non-2xx
     * with the platform's error message.
     */
    request<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T>;
    /**
     * One channel of the platform's socket, over the names the manifest declared.
     *
     * The shell owns the connection — one socket for the whole page, reconnecting, re-authorising —
     * and hands out a filtered view of a channel: this sends on it, and hears only it.
     *
     * `sync` is not reachable this way and never will be: a CRDT document is {@link
     * PluginContext.document}, which is where the leases, the presence and the frame codec live. What
     * this is for is a channel carrying something other than a document — `agent` carries a turn as it
     * is being written, which is the only way a transcript can show an answer arriving.
     */
    channel(name: string): PlatformChannel;
    /**
     * The signed-in user's **platform** preferences, over the keys the manifest declared.
     *
     * A last resort, and not the same thing as {@link SettingsApi.userValues}, which is where a
     * plugin's own per-person settings belong. This is for a preference the **server** reads: the
     * agent's "which folder do new chats go in" is read where a chat is created, so it cannot live in
     * a plugin's settings row without the server learning to look there.
     *
     * Reactive, and the same object the shell's settings dialog writes: a change in either place is a
     * change in both.
     */
    readonly preferences: PreferencesApi;
}

export interface PreferencesApi {
    /** The declared keys, and nothing else. Reactive. */
    readonly values: Ref<Record<string, unknown>>;
    /** Merges a patch. Keys the manifest did not declare are dropped rather than sent. */
    set(patch: Record<string, unknown>): Promise<void>;
}

/** A named channel on the platform's socket. See {@link CoreApi.channel}. */
export interface PlatformChannel {
    /** Queued while the socket is down and sent when it comes back, like the shell's own traffic. */
    send(message: Record<string, unknown>): void;
    /** Every message on this channel. Returns the unsubscribe. */
    on(listener: (message: Record<string, unknown>) => void): () => void;
}

export interface PluginContext {
    readonly pluginId: string;
    readonly platform: PlatformInfo;
    /** The platform's own routes, over the prefixes this plugin's manifest declared. */
    readonly core: CoreApi;
    readonly containers: ContainerApi;
    readonly blobs: BlobApi;
    /** Rendering a container to a file (D13) — what a plugin sends when text will not carry it. */
    readonly exports: ExportApi;
    readonly capabilities: CapabilityRegistry;
    readonly commands: CommandRegistry;
    readonly settings: SettingsApi;
    readonly ui: UiApi;
    readonly events: EventBus;
    readonly log: PluginLogger;
    /**
     * Asks this plugin's own **backend service** to do something (D9, ADR 0010): send this mail, post
     * this message, refresh this folder.
     *
     * The call goes through the platform rather than over the wire, and it has to: a plugin's frontend
     * is held to `connect-src 'self'` (D4) and cannot reach its service's origin. What the platform
     * does on the way is the useful part — it checks that this user has the named permission on that
     * container, in the same guard as every other permission question, before the service hears about
     * it at all.
     *
     * `containerId` is required because it is what that check is *on*. An action about nothing in
     * particular has no permission to check and therefore no place here.
     *
     * Rejects when the plugin has no service, when it has no service token, when the service does not
     * answer, and when the service refuses. The four are distinguishable in the message and not in the
     * type: to the caller they are all "that did not happen".
     */
    rpc(request: {
        containerId: string;
        action: string;
        payload?: unknown;
        permission?: PermissionLevel;
    }): Promise<unknown>;
    /**
     * Opens the CRDT document of a container the plugin is allowed to read.
     *
     * The server has been a full Loro peer since Milestone 1, but the *client's* document layer lands
     * with the editor in Milestone 3 — until then this rejects rather than handing back a handle that
     * silently drops writes. Container types whose state is structural rather than textual (the
     * directory plugin, for one) never call it.
     */
    document(containerId: string): Promise<DocumentHandle>;
}

export interface ContainerContext extends PluginContext {
    readonly containerId: string;
    /** The container row, reactive: a rename from another tab updates it in place. */
    readonly container: Ref<Container>;
    readonly permission: Ref<PermissionLevel>;
    readonly mode: RenderMode;
    /** The shadow root this instance is mounted in. Plugins that measure layout need it. */
    readonly root: ShadowRoot;
    /** State that belongs to this *view* rather than to the components drawing it. */
    readonly view: ViewStateApi;
    /** Runs when the instance is unmounted — the plugin's only teardown hook. */
    onDispose(fn: () => void): void;
}

/**
 * Where a view keeps what it is *doing*, as opposed to what it is showing.
 *
 * A plugin instance is rebuilt more often than it looks: splitting a pane changes the shape of the
 * layout tree, so the shell reconstructs the subtree at that position; a tab dragged to another pane
 * arrives as a new instance; a tab pushed out of the pane's live-instance window comes back as one.
 * The container survives all of that — it is in the database and in a CRDT — but a `ref` inside a
 * component does not, and neither does the scroll offset, the open item, the half-typed reply.
 *
 * So anything of that kind goes here instead:
 *
 * ```ts
 * const selected = ctx.view.ref<string | undefined>("selected", undefined);
 * ```
 *
 * It behaves exactly like a local `ref`, except that the *next* instance of this view is handed the
 * same one. The scope is the view — the same container open in two panes has two of these, because
 * they are two views and they scroll independently — and it is released when the view is closed.
 *
 * Never a store of record. It is in memory, it is dropped when the tab closes, and it is capped, so
 * nothing that would be missed belongs in it: that is what `containers`, `document()` and `settings`
 * are for.
 */
export interface ViewStateApi {
    /**
     * This view's own `name`d piece of state. `initial` applies only the first time — an instance
     * built after the first one gets what its predecessor left.
     */
    ref<T>(name: string, initial: T): Ref<T>;
}
