/**
 * What a container type says when somebody presses `Ctrl+F` inside it (ADR 0059).
 *
 * Three questions, each with a platform default, which is the whole reason the panel works in every
 * container before any plugin implements a thing:
 *
 * ```
 * find    ContainerTypeImpl.search      default: the platform index, scoped to this subtree
 * draw    ContainerTypeImpl.renderHit   default: the shell's own row — icon, title, path, snippet
 * go      ContainerTypeImpl.reveal      default: open the hit's container in a tab
 * ```
 *
 * ## The two shapes of hit
 *
 * A container is asked one of two questions and the panel has to hold both, because `Ctrl+F` is one
 * keystroke.
 *
 * **What beneath you matches?** A mail account, a chat server, a folder, a library. Every hit is a
 * different container, and the platform's index already answers this — one `search_document` row per
 * container, filtered to a subtree.
 *
 * **Where inside you does this appear?** A document, a PDF, a table. Every hit is a *range*, and the
 * index cannot answer it at all: with one row per container the most it can say is "this document
 * matched", once, when the honest answer is "in eleven places".
 *
 * {@link ContainerSearchHit.locator} is what lets one list hold both. A subtree hit leaves it unset
 * and names another container; an in-view hit sets it and repeats the container being searched.
 */
import type { Component } from "vue";
import type { ContainerContext, PluginContext } from "./context.js";

/** One entry in the search panel's list. */
export interface ContainerSearchHit {
    /**
     * Distinct within one result set, and stable while the query does not change.
     *
     * Not the container id: a find-in-view returns many hits on the *same* container, and a list keyed
     * by container would collapse them into one row and move the keyboard's cursor to the wrong place.
     */
    id: string;
    /** What clicking this is ultimately about. The container being searched, for an in-view hit. */
    containerId: string;
    /** The container type of {@link containerId} — what decides which plugin draws the row. */
    type: string;
    /**
     * What to call this, which is not the same question for the two shapes of hit.
     *
     * A hit that **names another container** is called by that container's title, and the row draws it
     * as the answer. A hit that names a place **inside the container being searched** is called by
     * where that place is — "Page 4" — because the container's own name is in the tab strip, on
     * screen, already.
     *
     * An in-view provider with no useful name for a position leaves this **empty**, and the row then
     * has no first line at all (ADR 0064). A document's find-in-view is exactly that case: it used to
     * number its hits "Match 1", "Match 2", which tells the reader only that a list is a list.
     */
    title: string;
    /** The container's own icon as a lucide name, or null for whatever the type uses. */
    icon?: string | null;
    /**
     * Where it sits, root first, so a row can show a path without a query per hit.
     *
     * Omitted by an in-view hit, which is not anywhere else: the container is the one the panel is
     * already attached to, and repeating its path on every row spends the column on what the reader
     * can see in the tab strip.
     */
    path?: { id: string; title: string; type: string }[];
    /**
     * The matching words with everything else around them. `<mark>` is the only markup that may
     * appear and the only one that is rendered; **everything else must be escaped by whoever wrote
     * it**, and the shell rebuilds the marks as elements rather than trusting the string (see the
     * client's `snippet.ts`). A provider with nothing to quote leaves it unset.
     */
    snippet?: string;
    /**
     * Where inside the container this is — **opaque to the shell**, handed straight back to
     * {@link ContainerTypeImpl.reveal}.
     *
     * A character offset, a page number, a cell reference, a message id: the type that produced it is
     * the only thing that has to understand it, which is what keeps the panel from having to know
     * what "a place inside a container" means for eleven different types.
     */
    locator?: unknown;
}

/**
 * **Where a hit is, said only as far as the reader does not already know it** (ADR 0064).
 *
 * Every row in every result list is two lines: this one, which is where the thing is, and the
 * matching text underneath. The shell computes this — it is the only party that knows both what is
 * being searched and which types capture a subtree — and hands it to whoever draws the row.
 *
 * Two subtractions have already been applied, and both of them are why a row must not build a
 * breadcrumb out of {@link ContainerSearchHit.path} itself:
 *
 * - **Everything the reader is standing in.** A panel searching one channel repeats that channel on
 *   every row, in the one place on the screen where it is already beyond doubt. So the ancestry is
 *   cut below the searched container, and a search inside the thing that was found leaves nothing at
 *   all — which is a line that is not drawn rather than a line that is blank.
 * - **Everything above the container a click would open** (ADR 0060). A chat message's location is
 *   the chat application and the room; that the application happens to be filed under "Integrations"
 *   is where the *mirror* lives, not where the message was said.
 *
 * A row that knows its own tree should read {@link entries} and name the two or three that mean
 * something — the server and the room, the account and the mailbox — rather than printing every
 * level of a hierarchy the plugin invented for itself. {@link text} is for everyone else.
 */
export interface HitLocation {
    /**
     * The ancestors still worth naming, root first, after both subtractions. Possibly empty.
     *
     * Not always containers: a hit from upstream (ADR 0062) carries a synthetic entry for the room it
     * was found in, because the row wants a *name* and that is still the true one.
     */
    entries: readonly { id: string; title: string; type: string }[];
    /**
     * {@link entries} as one breadcrumb, trimmed at the front to the nearest few with a leading
     * ellipsis, or `""` when there is nothing left to say. What a row draws unless it knows better.
     */
    text: string;
    /**
     * This hit is a place **inside the container being searched** — a find-in-view hit, where the
     * "where" is a position rather than an ancestry and {@link ContainerSearchHit.title} is what the
     * provider chose to call it.
     */
    here: boolean;
}

/**
 * What a {@link ContainerSearchProvider.renderHit} row is given as `ctx`.
 *
 * A container's context where the search is attached to a container, and the plugin's own where it is
 * not — the global palette searches everything and is standing in no container. The union is the
 * honest type: the shell cannot invent a container for a row to belong to, and a fabricated one would
 * be a lie a row could read `title` off.
 */
export type HitRowContext = ContainerContext | PluginContext;

export interface ContainerSearchRequest {
    /**
     * What the person typed, exactly. Not trimmed — a trailing space is a word boundary, and a
     * provider that wants it gone can say so.
     */
    query: string;
    /**
     * Aborted when the query changes, when the panel closes and when the view goes away.
     *
     * Stop iterating when it fires. A provider that reaches a network — a mirror asking the server it
     * mirrors — must pass it on, or a fast typist leaves a request per keystroke in flight.
     */
    signal: AbortSignal;
    /**
     * How many the panel will take before it stops pulling.
     *
     * A ceiling rather than a quota: yielding fewer is a complete answer, and yielding more is
     * harmless because the panel simply stops reading. It exists so a provider that can bound its own
     * work — `limit` on a query, a page size upstream — knows what to bound it to.
     */
    limit: number;
    /**
     * What the platform's index has **already answered**, for {@link ContainerSearchProvider.searchUpstream}
     * only. Empty for {@link ContainerSearchProvider.search}, which is not a second opinion.
     *
     * A mirror's upstream is asked a question about *its* world and answers about all of it, mirrored
     * or not: RocketChat's `chat.search` has no idea which of the messages it returns Note happens to
     * hold a copy of. Without this the same message comes back twice — once as the container it
     * already is, once as a thing to import — and it keeps coming back as a thing to import forever,
     * because clicking it changes nothing that the next search can see.
     *
     * So the upstream half is handed the local half and told not to repeat it. The comparison lives
     * in the plugin because only the plugin knows what makes two of these the same thing: a message
     * id, a mailbox and a UID, a page title. The rows are containers, so a provider that needs their
     * `config` reads them with `ctx.containers.many` — one request for the lot.
     */
    already: readonly ContainerSearchHit[];
}

/**
 * The three members {@link ContainerTypeImpl} gains. Written as its own interface so that this file
 * can carry the explanation, and mixed into the container type there.
 */
export interface ContainerSearchProvider {
    /**
     * Finds what matches inside this container.
     *
     * An `AsyncIterable`, following `children()`, and for the same reason: a mirror's answer is a
     * round trip to somebody else's server, and the first hit should not wait for the last. A
     * provider that has every hit in hand yields them from an ordinary `async *` and pays nothing for
     * the shape.
     *
     * Omitted by a type whose subtree is the whole of what is inside it — a folder, an account, a
     * library. The platform then answers from its own index, filtered to this container and
     * everything beneath it, which is a better answer than most plugins could write and is already
     * ACL-checked.
     */
    search?(ctx: ContainerContext, request: ContainerSearchRequest): AsyncIterable<ContainerSearchHit>;
    /**
     * What the **upstream** behind this container has, past what has been mirrored (ADR 0062).
     *
     * A third answer, beside {@link search} and the platform's index, and it exists because a mirror
     * is bounded on purpose: the platform's index holds the recent slice a poll has fetched, and the
     * rest is on somebody else's server. Without this, "search my mail" answers with *some* of
     * somebody's mail and does not say so.
     *
     * **Runs after the platform's own answer, and only when there is one.** A type that implements
     * {@link search} has replaced the default outright and is expected to say everything it wants to
     * say there; this is for the types that keep the index's answer and have more to add. It runs on
     * the first page only — upstream paging is somebody else's idea of a page and there is nothing
     * useful to line it up with.
     *
     * **Failing is not failing the panel.** The mail server is unreachable, the token has expired, the
     * request timed out: the local answer is still on screen and still correct, so a rejection here is
     * logged and the list stands. That is the whole reason this is separate from {@link search} rather
     * than more of it.
     *
     * Pass `request.signal` on. A search box that reaches somebody else's mail server on every
     * keystroke is a denial-of-service attempt with good intentions, and the panel's debounce and
     * abort are what stop it being one.
     */
    searchUpstream?(
        ctx: ContainerContext,
        request: ContainerSearchRequest
    ): Promise<{
        hits: ContainerSearchHit[];
        truncated?: boolean;
        /**
         * What to call the system these came from, in the reader's words.
         *
         * The panel puts the upstream's hits under a heading of their own, because the same mail can
         * honestly appear in both halves of the list. That heading used to read "On the server", and
         * the first person to see it asked what it meant — reasonably, since Note has a server too,
         * and everything in the list above is also "on the server" in that sense. Naming the system
         * is what makes the distinction legible: "Only on Rocket.Chat" says both that these are not
         * here yet and where "there" is.
         *
         * A plain product name — "Rocket.Chat", "the mail server", "the wiki" — not a hostname. The
         * reader is already inside this account and does not need to be told its address; they need
         * to be told that these results are somewhere else.
         */
        source?: string;
    }>;
    /**
     * Draws one hit **on a container of this type**, wherever it was found.
     *
     * Looked up by the hit's own `type`, not by what is being searched: a search under a folder
     * returns documents, mails and drawings at once, so the plugin that knows how to draw a mail is
     * the one that declared mail — never the one whose container the panel is attached to.
     *
     * Handed `{ hit, ctx, location }`, and mounted in a shadow root of its own with this plugin's
     * stylesheets adopted, exactly as a container instance is.
     *
     * **`location` is where the hit is, already relative to where the reader is standing**
     * ({@link HitLocation}, ADR 0064). Draw it as the row's first line and draw nothing when it is
     * empty: that is what makes the same row read as "Rocket.Chat / #backlog" in the palette, as
     * "#backlog" inside the server, and as neither inside the room itself. A row that reads
     * `hit.path` instead is a row that repeats the panel's own title twenty times.
     *
     * **`ctx` is a {@link HitRowContext}, which is not always a container's.** In a container's search
     * panel it is the *searched* container's — never the hit's — so a row can reach `ui`, `containers`
     * and the rest. In the global palette there is no searched container at all, and the row is handed
     * this plugin's own {@link PluginContext} instead. Everything a row normally needs is on both;
     * narrow with `"container" in ctx` before reading the container, and have an answer for when it is
     * not there. A row that simply required a container is why chat results in the palette used to be
     * drawn by the shell — the wrong shape, with the message printed twice and the speaker left out.
     *
     * Omitted by nearly everything. The shell's row — icon, title, path, marked snippet — is a good
     * answer for anything whose hit is a container with a name, and a custom row is worth it where a
     * hit is not shaped like that: a chat message is a face, a person and a time.
     */
    renderHit?: Component;

    /**
     * Shows the place a hit names, inside the instance the panel is attached to.
     *
     * Called on the **mounted instance in that view**, not on a fresh one — the shell keeps a registry
     * of live instances by view key for exactly this. So a document scrolls to the offset and selects
     * it; it does not open a second copy of itself to do so.
     *
     * Return `false` to say "I could not show that", and the shell falls back to opening the hit's
     * container in a tab — which is also what a type without this member gets. That fallback is why
     * the panel is useful before anybody implements this.
     */
    reveal?(ctx: ContainerContext, hit: ContainerSearchHit): boolean | void | Promise<boolean | void>;
    /**
     * What the panel says when this provider found nothing — in place of "Nothing here matches".
     *
     * For the case where **an empty answer means something other than absence**, and the reader would
     * otherwise draw the wrong conclusion from it. A PDF that is a scan has no text layer at all, so
     * every search in it returns nothing; "nothing matches" reads as *this document does not contain
     * that*, when the truth is that this document does not contain any words at all.
     *
     * Called only when the result set is empty and there was a query, and only after `search` has
     * finished — so it may consult whatever that left behind. Returning `undefined` keeps the
     * shell's own wording, which is the right answer for a document that genuinely has no match.
     */
    emptyMessage?(ctx: ContainerContext): string | undefined;
}
