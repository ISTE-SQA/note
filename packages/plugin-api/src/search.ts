/**
 * What a container type says when somebody presses `Ctrl+F` inside it (ADR 0059).
 *
 * Five questions, each with a platform default, which is the whole reason the panel works in every
 * container before any plugin implements a thing:
 *
 * ```
 * where   ContainerTypeImpl.searchContext  default: one scope — this container (ADR 0059)
 * find    ContainerTypeImpl.search         default: the platform index, scoped to that container
 * draw    ContainerTypeImpl.renderHit      default: the shell's own row — icon, title, path, snippet
 * go      ContainerTypeImpl.reveal         default: open the hit's container in a tab (ADR 0028)
 * mark    ContainerTypeImpl.markHits       default: nothing is highlighted in the view itself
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
import type { RevealTarget } from "./navigation.js";

/**
 * One entry in the search panel's list: a {@link RevealTarget} with a result row's extras on it.
 *
 * It **is** a reveal target rather than merely resembling one, and that is the point — clicking a row
 * and clicking an embedded container are the same gesture reaching the same `reveal`, so a type that
 * learned to show a search hit already knows how to be opened into (ADR 0028).
 */
export interface ContainerSearchHit extends RevealTarget {
    /**
     * Distinct within one result set, and stable while the query does not change.
     *
     * Not the container id: a find-in-view returns many hits on the *same* container, and a list keyed
     * by container would collapse them into one row and move the keyboard's cursor to the wrong place.
     */
    id: string;
    /**
     * What to call this, which is not the same question for the two shapes of hit.
     *
     * A hit that **names another container** is called by that container's title, and the row draws it
     * as the answer. A hit that names a place **inside the container being searched** is called by
     * where that place is — "Page 4" — because the container's own name is in the tab strip, on
     * screen, already.
     *
     * An in-view provider with no useful name for a position leaves this **empty**, and the row then
     * has no first line at all (ADR 0059). A document's find-in-view is exactly that case: it used to
     * number its hits "Match 1", "Match 2", which tells the reader only that a list is a list.
     */
    title: string;
    /** The container's own icon as a lucide name, or null for whatever the type uses. */
    icon?: string | null;
    /**
     * The matching words with everything else around them. `<mark>` is the only markup that may
     * appear and the only one that is rendered; **everything else must be escaped by whoever wrote
     * it**, and the shell rebuilds the marks as elements rather than trusting the string (see the
     * client's `snippet.ts`). A provider with nothing to quote leaves it unset.
     */
    snippet?: string;
}

/**
 * **Where a hit is, said only as far as the reader does not already know it** (ADR 0059).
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
 * - **Everything above the container a click would open** (ADR 0028). A chat message's location is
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

/**
 * One of the containers a panel should ask about, and who answers for it (ADR 0059).
 *
 * `Ctrl+F` inside a mail account used to be one question about one container, ranked by relevance
 * alone: the mail open in the reading pane was one row among four thousand, and the five occurrences
 * inside its body were that one row. What the reader means is a list of questions — *this mail, then
 * this folder, then everything* — so the type that knows what is on screen says so, and the panel asks
 * each in turn and draws each as a section.
 *
 * Nested scopes are expected and are the ordinary case: a hit inside the first is inside the third as
 * well, and the **nearer section keeps it**.
 */
export interface SearchScope {
    /** The container to search. Usually inside the panel's own; it may be outside, and then it widens. */
    containerId: string;
    /**
     * The section heading — "This mail", "#backlog", "Personal / INBOX".
     *
     * In the reader's words, and about *this* container rather than about the kind of thing it is:
     * "Everything in Personal" says which account, where "the account" says only that a hierarchy
     * exists. A single scope is not headed at all, so the label of a lone scope is never seen.
     */
    label: string;
    /**
     * This plugin's own {@link ContainerSearchProvider.search} answers this scope, and the index is
     * not asked about it.
     *
     * **Declared rather than inferred**, because an empty iterator cannot mean both "I decline" and "I
     * looked and there is nothing", and the panel has to tell those apart to know whether to fall back
     * to the index. Say it for a container this view has *drawn* — the mail on screen, the page — where
     * the plugin can point at the places and the index can only say the container matched, once.
     */
    answeredHere?: boolean;
    /**
     * Ask this scope's upstream too (ADR 0062), scoped to this container rather than to the panel's.
     *
     * What makes "the open room first, then the whole server" reach past the mirror as well as inside
     * it: the door already takes a container id, and a mail service reads the mailbox out of it.
     */
    upstream?: boolean;
}

export interface ContainerSearchRequest {
    /**
     * What the person typed, exactly. Not trimmed — a trailing space is a word boundary, and a
     * provider that wants it gone can say so.
     */
    query: string;
    /**
     * **Which container is being asked about** — one of the {@link SearchScope}s this type named.
     *
     * A panel is a list of questions rather than one (ADR 0059), so a provider is called once per
     * scope and has to know which: mail answers "the mail on screen" with the places inside its body
     * and answers "the account" not at all, leaving that one to the index.
     *
     * Equal to `ctx.containerId` for a type that names no scopes, which is what every provider
     * written before this saw and why they can ignore it.
     */
    scope: string;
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
     * **Which containers a search in this view should ask about, nearest first** (ADR 0059).
     *
     * The one thing the shell cannot work out for itself. A mail account is one container holding
     * every folder, and a chat server one holding every room, so the panel sees the same subtree
     * whether the reader has a mail open in front of them or nothing — only the mounted instance knows
     * which, and until this existed the only thing in the product that used that knowledge was a *row*,
     * to shorten a breadcrumb.
     *
     * Answering with nothing (or not implementing this) is one scope: the panel's own container,
     * answered by {@link search} if there is one and by the index otherwise, with no heading over it.
     * That is what every type did before this and what most should keep doing.
     *
     * Called at the start of every run rather than watched. A reader who switches rooms mid-query gets
     * the new order on the next keystroke, and a list that reshuffles under a still keyboard is worse
     * than one that is a moment old.
     *
     * Keep it short — three is the useful depth, and the panel caps it. Each scope is a request.
     */
    searchContext?(ctx: ContainerContext): SearchScope[] | undefined;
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
     * ({@link HitLocation}, ADR 0059). Draw it as the row's first line and draw nothing when it is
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
     * **Paints the matches that are inside what this view has drawn** (ADR 0059).
     *
     * Shaped after `reveal` (`navigation.ts`) deliberately, and dispatched the same way — to
     * the instance mounted in the view, through the `viewKey` registry. `reveal` means *take me there*
     * and happens on a click; this is the standing highlight while the query lives, and it is the
     * plugin's for the reason `reveal` is: the shell does not know where in a rendered mail the words
     * are, and must not reach into a tree somebody else's renderer owns to find out.
     *
     * Called whenever the results or the cursor change, with **every** hit this type contributed for
     * this view and which one the keyboard is on, and called with an empty list to clear — which is
     * the only teardown there is, so a highlight that outlives its query is this method not being
     * called with nothing rather than a leak somewhere else.
     *
     * `@note/ui/lib/find-text` is the walker most implementations want; nothing obliges a type to use
     * it, and a type whose matches are not text — a page of a PDF, a cell in a grid — will not.
     */
    markHits?(
        ctx: ContainerContext,
        marks: {
            /** What was typed, in case a provider re-finds rather than remembering its own hits. */
            query: string;
            /** Every hit of this type's own making that is currently listed. Empty means clear. */
            hits: readonly ContainerSearchHit[];
            /** The id of the one under the keyboard, when there is one. */
            active?: string;
        }
    ): void;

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
