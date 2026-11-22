import { logger } from "@/lib/logger";
import { openMark } from "@/lib/open-trace";
import type { Container } from "@note/protocol";
import { containerInstance, embeddedInstance, whenContainerShown } from "@/state/container-instances";
import type { ContainerSearchHit, RevealTarget } from "@note/plugin-api";

/**
 * What any search surface can hand {@link openSearchHit}.
 *
 * A container's panel holds {@link ContainerSearchHit}; the palette and the start page hold the
 * index's `SearchHit`, which has no `id` because there a container is its own identity. The one
 * difference between them is that field, so it is the one thing made optional here.
 */
export type OpenableHit = Omit<ContainerSearchHit, "id"> & { id?: string };
import { router } from "@/router";
import { anythingCapturesOpen, capturesOpen } from "@/state/container-types";
import { findContainer, loadAncestors, select } from "@/state/containers";
import { leaves } from "@/lib/layout-tree";
import {
    activateTab,
    activateViewGroup,
    activeGroup,
    ensureViewGroupsLoaded,
    focusPane,
    openGroups,
    openInLayout,
    savedGroups
} from "@/state/layout";
import { awayScreens, compact, mobileScreen, showScreen } from "@/state/mobile";
import { tabViewKey } from "@/state/view-state";
import type { LayoutNode, LayoutTab, ViewGroup } from "@note/protocol";
import { forgetOpened, rememberOpened } from "@/state/recents";
import { toast } from "vue-sonner";

/**
 * Opening a container: a tab in the focused pane of the current view group (§6.3).
 *
 * This is the shell's single door. The palette, the full search view, a notification's action, a
 * sidebar row and a plugin's `ui.open` all come through here, so "what opening means" is decided once
 * — including the part that is easy to forget, which is that the container may be one the tree has
 * never loaded. The whole point of an index is that it reaches further than what is on screen.
 *
 * `preview` is VS Code's italic tab: a glance replaces the last glance, while anything the user asked
 * for by name stays. The sidebar passes `true`; a followed link does not.
 *
 * **And what opens is not always what was asked for** (ADR 0028). A type that declares `openCapture`
 * is an application over everything beneath it, so opening a chat message opens the chat client with
 * that room and that message showing. That resolution happens here, once, for every door that leads
 * here — which is the whole reason it moved: it used to live in `openSearchHit`, where only a search
 * hit could reach it, and an embedded event, a followed reference and a notification all opened the
 * bare container instead. Pass {@link OpenOptions.exact} to turn it off.
 */
export interface OpenOptions {
    /** VS Code's italic tab: a glance that the next glance replaces. */
    preview?: boolean;
    /** Leave the sidebar's highlight where it is — a followed link, a reveal into an open client. */
    keepSelection?: boolean;
    /** The tab whose subject has moved — see `OpenTabOptions.replace`. */
    replace?: string;
    /**
     * **Open this container itself; let no ancestor capture it** (ADR 0028).
     *
     * For the two gestures where a person pointed at one specific container and said "that one": a
     * sidebar row, and a container dragged into a pane. Also for a plugin that *is* the application
     * and is putting one of its own insides out into a tab — a chat client whose pane is too narrow
     * to split does not want to be reopened at that room, it wants the room.
     *
     * It is also what stops the fallback recursing: a `reveal` that answers "I cannot show that" ends
     * in an exact open of the thing that was asked for, which is where this started.
     */
    exact?: boolean;
    /**
     * **The view the open came from**, when the caller is drawn inside one — an embed's caption or a
     * reference badge passes its own view key (ADR 0028).
     *
     * Capture never resolves to a container already mounted along that key: the reader is looking at
     * it, and asking it to reveal a block of itself is a click that at best scrolls to where they
     * already are. The target is opened as itself instead.
     */
    from?: string;
    /**
     * What to hand the capturing container, when the caller knows more than the container id.
     *
     * A search hit does: it carries the locator that says *where inside* — the eleventh match, this
     * message, that page — and its ancestry came free with the query. Everything else leaves it unset
     * and the shell builds one out of the container and its ancestors.
     */
    reveal?: RevealTarget;
}

/**
 * The shell's one way to open a container by id: checks it can be read (and tells the person when it
 * cannot), follows links to their target, and otherwise lets an ancestor capture it unless `exact`.
 * See {@link OpenOptions}.
 */
export async function openContainer(containerId: string, options: OpenOptions = {}): Promise<void> {
    /**
     * Three answers arrive here as one, and that is deliberate.
     *
     * `findContainer` gives back nothing for a container that has been **deleted** — soft deletion
     * leaves it readable, and opening one would be a tab that fails on the first write — for one that
     * is **not there**, and for one that is somebody else's and **not shared** with this reader. The
     * platform cannot tell the last two apart on purpose (`AclService.require` answers both with a
     * 404, so that guessing ids tells nobody which guesses were real), so neither can this, and the
     * message says both rather than picking one and being wrong half the time.
     *
     * It asks through the batch route, which answers 200 with the id left out (ADR 0059). A link
     * somebody sent to something they forgot to share is an ordinary thing to click, and it should
     * not be a red line in the console on top of everything else.
     */
    const container = await findContainer(containerId);
    if (!container) {
        logger.warn("could not open a container", containerId);
        toast.error("That is not available", {
            description: "It may have been deleted, or it may not be shared with you."
        });
        // And it must stop being offered: the shortlist is the one place that would keep proposing a
        // container the user can no longer open, once per start page, forever.
        forgetOpened(containerId);
        return;
    }
    // Keeps the sidebar's highlight in step. The layout owns what is *shown*; the selection is still
    // what the tree draws a highlight on and what its context menu acts on.
    if (!options.keepSelection) {
        select(containerId);
    }
    /**
     * A **link** (§2.3) is a way to reach something, so following one opens what it points at. The
     * highlight stays on the row that was clicked — that is where the user is in the tree, and moving
     * it to a target three folders away would scroll the sidebar out from under them.
     */
    if (container.linkTo) {
        await openContainer(container.linkTo, { ...options, keepSelection: true });
        return;
    }

    /**
     * **Capture** — what opens is the application, and this is what it is handed (ADR 0028).
     *
     * After the link, because a link is a way to *reach* something and what it reaches is what gets
     * captured; before everything below, because from here on the subject of this call is the
     * capturing container: it is what the sidebar highlights, what the shortlist counts, and what the
     * tab is for.
     *
     * The reveal is queued **by container**, not by tab. `openContainer` may have had to create a
     * workspace before it could put a tab in one, and until that lands there is no active tab to name
     * — which is exactly what a reveal after a capture runs into, because capture is most useful from
     * the palette and the palette is most useful when nothing is open.
     */
    if (!options.exact) {
        const captured = await capturedOpen(container, options.reveal, options.from);
        if (captured) {
            await openContainer(captured.capture.id, { ...options, exact: true, reveal: undefined, from: undefined });
            whenContainerShown(captured.capture.id, (instance) => {
                void revealIn(instance.viewKey, captured.target);
            });
            return;
        }
    }

    // Every way in comes through here, which is why the shortlist the start page offers is recorded
    // here too: one call site, one count per open, however the user got here.
    rememberOpened(containerId);

    if (router.currentRoute.value.name !== "shell" && router.currentRoute.value.name !== "container") {
        // Opening from the full search view: the shell has to be on screen before a tab in it means
        // anything. The layout is server-side state, so it is already loaded by the time we arrive.
        await router.push({ name: "shell" });
    }

    /**
     * A structural container is a **place**, and opening one opens it.
     *
     * It used to depend on whether the place's plugin drew anything: a directory got its listing, and
     * a calendar's month or a wiki's file drawer got `reveal` — shown where it lives, expanded in the
     * tree — on the reasoning that those *are* their children and there was nothing else to show. The
     * reasoning held right up to the part where somebody double-clicks a category of four hundred
     * pages and the shell answers by highlighting a row. The platform now lists any place whose plugin
     * has no view of its own (`ContainerHost` → `ContainerListing`), so there is always something
     * behind the gesture and no branch left to take here.
     *
     * The sidebar's *single* click never reaches this: a place is toggled by clicking it, which is
     * `ContainerRow.open`. This is the deliberate gesture — double-click, a search hit, `ui.open`.
     */
    await ensureViewGroupsLoaded();
    // `replace` names a tab whose subject has moved — see `OpenTabOptions.replace`.
    openInLayout(containerId, {
        preview: options.preview === true,
        ...(options.replace ? { replace: options.replace } : {})
    });
    // On the phone the screen that opened it — Browse, Search — comes away when the tab in front
    // changes (`MobileShell`). Opening the tab that is *already* in front changes nothing, so it is
    // said here: tapping the document you are on, in the tree, still means "take me there".
    if (compact.value && awayScreens.has(mobileScreen.value)) {
        showScreen("page");
    }
}

/**
 * Opening a container by going to a tab that can already show it, in **any** open workspace — and
 * failing that, in a saved one that is closed — which is what a notification does
 * (`state/notifications.ts`). Falls back to {@link openContainer} when no workspace can.
 *
 * {@link openContainer} only ever looks in the workspace in front, which is right for a gesture made
 * inside that workspace: a sidebar row or a search hit belongs where the person is working. A
 * notification is not made inside anything. It arrives from outside, about a room whose chat client
 * is likely already open in the workspace kept for chat, and opening a second client in whatever
 * workspace happened to be in front leaves the person with two copies and the wrong one showing.
 *
 * "Can show it" is the tab of the container itself, or of an ancestor that captures opens (ADR 0028):
 * the RocketChat server's tab shows any room and any message under it. The workspace in front is asked
 * first, then the others, most recently used first; within one, the container's own tab beats an
 * application over it.
 *
 * **Then the saved workspaces nobody has open** (2026-10-10). "I have a RC saved workspace with RC
 * only, and I want all RC notifications to be opened with this one": a workspace kept for chat is
 * where chat belongs whether or not it happens to be open, and opening the client a second time in the
 * workspace in front was the same two-copies answer the open case above already refused. The saved
 * workspace is opened — `activateViewGroup` sends `open` with the switch — and its tab used exactly as
 * an open one's would be. Only when no saved workspace can show it either does the open land in front.
 */
export async function openWhereShown(containerId: string): Promise<void> {
    await ensureViewGroupsLoaded();
    openMark("workspaces loaded");
    const container = await findContainer(containerId);
    openMark("container found", container ? { type: container.type } : "missing");
    const found = container && !container.linkTo ? await tabShowing(container) : undefined;
    openMark(
        "tab chosen",
        found ? { group: found.group.name, open: found.group.open, tab: found.tab.containerId } : "none"
    );
    if (!container || !found) {
        await openContainer(containerId);
        return;
    }
    const { group, pane, tab, path } = found;
    if (router.currentRoute.value.name !== "shell" && router.currentRoute.value.name !== "container") {
        await router.push({ name: "shell" });
    }
    if (group.id !== activeGroup.value?.id) {
        await activateViewGroup(group.id);
        openMark("workspace switched");
    }
    focusPane(pane.id);
    activateTab(pane.id, tab.id);
    select(container.id);
    openMark("tab active");
    const application = tab.containerId;
    if (application === null || application === container.id) {
        return;
    }
    const target: RevealTarget = { containerId: container.id, type: container.type, title: container.title, path };
    // The tab's own view when it is already mounted; otherwise whichever instance of the application
    // mounts first, which after a workspace switch is this tab's.
    const key = tabViewKey(tab.id);
    if (containerInstance(key)) {
        openMark("application already mounted");
        await revealIn(key, target);
    } else {
        whenContainerShown(application, (instance) => {
            openMark("application mounted");
            void revealIn(instance.viewKey, target);
        });
    }
}

type Showing = { group: ViewGroup; pane: LayoutNode; tab: LayoutTab; path: NonNullable<RevealTarget["path"]> };

async function tabShowing(container: Container): Promise<Showing | undefined> {
    const ancestry = anythingCapturesOpen.value && container.type !== fileType ? await loadAncestors(container.id) : [];
    openMark("ancestors loaded", ancestry.length);
    const path = ancestry.map((entry) => ({ id: entry.id, title: entry.title, type: entry.type }));
    const applications = new Set(ancestry.filter((entry) => capturesOpen(entry.type)).map((entry) => entry.id));
    const active = activeGroup.value;
    const others = openGroups.value.filter((group) => group.id !== active?.id).sort(byMostRecent);
    for (const group of active ? [active, ...others] : others) {
        const hit = handlerIn(group, container.id, applications);
        if (hit) {
            return { group, pane: hit.pane, tab: hit.tab, path };
        }
    }
    /*
     * **A closed saved workspace, the most specific first and then the most recently used.** Unlike
     * the open ones above there is no workspace in front to start from, so the order is by the match
     * rather than by the workspace: one holding the container's own tab beats any holding only an
     * application over it, however long ago it was used, because that is the one somebody kept *this*
     * in. Among equals the latest `lastActiveAt` wins, and among those the rail's order — `savedGroups`
     * is sorted by it and `sort` is stable — so the same click lands in the same place every time.
     */
    const candidates = savedGroups.value
        .filter((group) => !group.open)
        .flatMap((group) => {
            const hit = handlerIn(group, container.id, applications);
            return hit ? [{ group, ...hit }] : [];
        })
        .sort((left, right) => Number(right.exact) - Number(left.exact) || byMostRecent(left.group, right.group));
    const best = candidates[0];
    return best ? { group: best.group, pane: best.pane, tab: best.tab, path } : undefined;
}

/**
 * The tab in one workspace that can show a container: its own, or failing that one of an application
 * over it. `exact` says which, because that is what ranks one closed saved workspace above another.
 */
function handlerIn(
    group: ViewGroup,
    containerId: string,
    applications: ReadonlySet<string>
): { pane: LayoutNode; tab: LayoutTab; exact: boolean } | undefined {
    const tabs = leaves(group.layout).flatMap((pane) => pane.tabs.map((tab) => ({ pane, tab })));
    const own = tabs.find(({ tab }) => tab.containerId === containerId);
    if (own) {
        return { ...own, exact: true };
    }
    const application = tabs.find(({ tab }) => tab.containerId !== null && applications.has(tab.containerId));
    return application ? { ...application, exact: false } : undefined;
}

function byMostRecent(left: ViewGroup, right: ViewGroup): number {
    return Date.parse(right.lastActiveAt) - Date.parse(left.lastActiveAt);
}

/**
 * Asking a mounted instance to show a place inside itself, and opening the place itself if it will
 * not (ADR 0059, ADR 0028).
 *
 * **Ask the instance first.** A target may name a place *inside* the container this view is already
 * showing — the eleventh occurrence of a word in a document, a message in a room — and opening a tab
 * for that is opening a second copy of what is on screen. The instance mounted in this view is the
 * only thing that can scroll to it, and `state/container-instances.ts` is how it is reached.
 *
 * A `reveal` that returns `false` has said "I cannot show that" — a message deleted underneath the
 * list, a person that a chat client has no page for — and is treated as if it were not there. So is a
 * type that has no `reveal` at all, which is why a search panel was useful before any plugin
 * implemented one.
 *
 * **The fallback is `exact`**, and it has to be. This is reached *from* capture, so an open that
 * could be captured again would resolve to the same application, ask it the same question, get the
 * same `false`, and go round for ever.
 */
export async function revealIn(viewKey: string, target: RevealTarget): Promise<void> {
    const instance = containerInstance(viewKey);
    if (instance?.impl.reveal) {
        try {
            openMark("reveal asked", instance.type);
            if ((await instance.impl.reveal(instance.ctx, target)) !== false) {
                // A mark and not the end: a chat answers once the message is drawn, a mail account the
                // moment it has said which folder and row to show — the plugin says when it is shown.
                openMark("reveal returned");
                await revealInsideEmbed(viewKey, target);
                return;
            }
            openMark("reveal declined");
        } catch (error) {
            // A plugin that throws here has still been asked, and the container is still openable.
            logger.warn("a container type failed to reveal a target", instance.type, error);
        }
    }
    openMark("opening on its own");
    await openContainer(target.containerId, { exact: true });
}

/**
 * And then the last step, which the page cannot take: **the container the page embeds is asked too.**
 *
 * A page that captures shows a block of itself by scrolling to it (ADR 0028) — and a block that is a
 * container of its own knows things the page does not. A search for a word that lives in a table's
 * cell is the case this exists for: the document can find the `!embed[…]` line, and only the table
 * can find the cell. Before this the reader arrived at the card with the words still to look for by
 * eye, which is most of the way and not the whole way.
 *
 * Nothing is asked twice: this runs only when the view showed something *other* than the target
 * itself, which is exactly the capture case. A target the page does not embed, a type with no
 * `reveal`, a `reveal` that answers `false` — all of them leave the page where the first reveal put
 * it, which was already a correct answer to the question.
 */
async function revealInsideEmbed(hostKey: string, target: RevealTarget): Promise<void> {
    if (containerInstance(hostKey)?.containerId === target.containerId) {
        return;
    }
    const inner = await embeddedInstance(hostKey, target.containerId);
    if (!inner?.impl.reveal) {
        return;
    }
    try {
        await inner.impl.reveal(inner.ctx, target);
    } catch (error) {
        logger.warn("an embedded container failed to reveal a target", inner.type, error);
    }
}

/**
 * The application that should open instead of this container, and what to hand it (ADR 0028).
 *
 * A type that declares `openCapture` is claiming to be an application over everything beneath it, so
 * anything in its subtree opens *it*. The walk is over the container's ancestry, root first.
 *
 * **Outermost, not nearest.** A RocketChat message's path is `… / server / group / channel / message`,
 * and where two capturing claims nest the outer one is the application while the inner is a view
 * inside it. A channel is not a smaller RocketChat.
 *
 * **Where the ancestry comes from decides what this costs.** A search hit brings its own — the server
 * populates it so a result list can draw a breadcrumb without a query per hit — and nothing is
 * fetched. Every other door has only a container id, so the shell walks up itself: a request per
 * uncached level, cached in `containersById` for the rest of the session, and skipped entirely on an
 * instance where no installed type captures anything.
 *
 * An ancestry the ACL trimmed resolves to whatever is visible, which is the correct answer and not
 * always the expected one.
 *
 * **Two things are never captured** (ADR 0028):
 *
 * - **A file.** Under a chat message, a mail or a page it is an attachment, and the application above
 *   it has nothing better to show than a card for it: the chat client's `reveal` declined after
 *   waiting on a settle and two tabs opened, the mailbox opened on the mail and the file never did.
 *   A file's own viewer is where a file is read, and where a locator into it (a page of a PDF) means
 *   anything.
 * - **A container already on screen in the view the open came from** ({@link OpenOptions.from}). A
 *   captioned embed inside the page that holds its target resolved to that page, which was already
 *   open, and the click scrolled to the card that had been clicked.
 */
async function capturedOpen(
    container: Container,
    provided?: RevealTarget,
    from?: string
): Promise<{ capture: { id: string; title: string }; target: RevealTarget } | undefined> {
    if (!anythingCapturesOpen.value || container.type === fileType) {
        return undefined;
    }
    const path =
        provided?.path ??
        (await loadAncestors(container.id)).map((entry) => ({
            id: entry.id,
            title: entry.title,
            type: entry.type
        }));
    const capture = path.find((entry) => capturesOpen(entry.type));
    // `capture.id === container.id` is the container that captures being opened as itself, which is
    // simply opening it: an application is not a place inside itself.
    if (!capture || capture.id === container.id || intoItsOwnView(container, capture.id, from)) {
        return undefined;
    }
    const target: RevealTarget = provided
        ? { ...provided, path }
        : { containerId: container.id, type: container.type, title: container.title, path };
    return { capture, target };
}

/** The platform's file type: opened as itself, never captured (ADR 0028). */
const fileType = "file";

/**
 * Whether capture would only take the reader back to the view they clicked in.
 *
 * Only for a direct child: a table or a page embedded in the page that holds it resolves to that page,
 * already on screen, and a reveal there scrolls to the card that was clicked. Anything further down is
 * a different place in the capturing view — a quote of a message from another room in the chat client
 * that shows this one switches room, and a click on an event in the calendar goes to its day — so a
 * capturing container merely *somewhere* along the view is not enough.
 */
function intoItsOwnView(container: Container, captureId: string, from: string | undefined): boolean {
    return container.parentId === captureId && shownAlong(from).has(captureId);
}

/**
 * The containers mounted along a view key: the tab's own, and each embed on the way down to the view
 * that asked. A key nests as `<hostKey>/<containerId>` (`UiApi.embed`), so every prefix ending at a
 * slash is a view that encloses this one.
 */
function shownAlong(viewKey: string | undefined): Set<string> {
    const shown = new Set<string>();
    if (!viewKey) {
        return shown;
    }
    const segments = viewKey.split("/");
    for (let end = 1; end <= segments.length; end++) {
        const id = containerInstance(segments.slice(0, end).join("/"))?.containerId;
        if (id) {
            shown.add(id);
        }
    }
    return shown;
}

/**
 * Opening a search hit, from any surface: the palette, the start page, a container's own panel.
 *
 * Everything about *where* this lands is {@link openContainer}'s, including capture — a hit is one
 * more programmatic open, and it stopped being the only one that resolved an application in ADR 0028.
 * What is left here is the two things only a search surface knows.
 *
 * **The hit is the reveal target.** It carries the locator that says where inside — this match, this
 * message, this page — which a bare container id cannot, and its ancestry came free with the query,
 * so the walk is skipped.
 *
 * **`viewKey` is the panel's own view**, when the caller has one. A container's search panel passes
 * it so that a hit *inside what is already open* is revealed in place rather than opening a second
 * copy of it; the palette has no view of its own and passes nothing.
 */
export async function openSearchHit(
    hit: OpenableHit,
    options: { viewKey?: string; query?: string } = {}
): Promise<void> {
    /**
     * The index's hit has no `id` of its own, because a container **is** its identity there — only a
     * find-in-view returns several hits on one container and needs to tell them apart. Filling it in
     * here is what lets the palette, the start page and a container's panel all hand the same door
     * the hit they happen to hold.
     */
    const whole: ContainerSearchHit = {
        ...hit,
        id: hit.id ?? hit.containerId,
        /**
         * **What was typed**, for the type that has to find it inside itself (`RevealTarget.query`).
         *
         * The index answers with a container and no position, so a hit on a table cannot say which
         * cell it matched in and a hit on a page cannot say where on the page. The words can, and the
         * search box is the only thing that has them.
         */
        ...(options.query?.trim() ? { query: options.query.trim() } : {})
    };
    // Already open in the view that asked: the instance is right there, and revealing beats opening.
    if (options.viewKey) {
        const instance = containerInstance(options.viewKey);
        if (instance?.containerId === whole.containerId || instance?.impl.reveal) {
            await revealIn(options.viewKey, whole);
            return;
        }
    }
    await openContainer(whole.containerId, { reveal: whole });
}
