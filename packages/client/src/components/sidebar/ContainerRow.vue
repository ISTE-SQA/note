<script setup lang="ts">
import ContainerAppearanceDialog from "@/components/ContainerAppearanceDialog.vue";
import DropLine from "@/components/DropLine.vue";
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuSub,
    ContextMenuSubContent,
    ContextMenuSubTrigger,
    ContextMenuTrigger
} from "@note/ui/context-menu";
import type { LabelColor } from "@note/protocol";
import { api } from "@/state/auth";
import { vTooltip } from "@/state/tooltip";
import { slowWhile } from "@/lib/slow";
import { focusWasWalkedHere } from "@note/ui/lib/gesture";
import { noClickThrough } from "@note/ui/lib/click-through";
import { ScrollArea } from "@note/ui/scroll-area";
import { Input } from "@note/ui/input";
import { Skeleton } from "@note/ui/skeleton";
import type { ContainerTypeDescriptor } from "@/lib/api";
import {
    actionsFor,
    deletesImmediately,
    describeType,
    holdsSecrets,
    isCopyable,
    isDerived,
    isStructural
} from "@/state/container-types";
import { requestConfirmation } from "@/state/confirm";
import { requestName } from "@/state/name-prompt";
import { toast } from "vue-sonner";
import {
    canPaste,
    canPasteLink,
    clipboardTitle,
    copy as copyToClipboard,
    cut as cutToClipboard,
    paste,
    pasteLink
} from "@/state/clipboard";
import {
    childrenOf,
    containersById,
    ensureContainer,
    expanded,
    isExpandable,
    levelPending,
    remove as removeContainer,
    rename as renameContainer,
    rowKey,
    select,
    selectedContainerId,
    setAppearance,
    toggleExpanded,
    type TreeScope
} from "@/state/containers";
import { asOneGesture } from "@/state/undo";
import { place, placeInside } from "@/state/placement";
import { openContainer } from "@/components/search/navigate";
import { noteTreeClick } from "./auto-reveal";
import { addFavouriteAt, favourites, isFavourite, toggleFavourite } from "@/state/favourites";
import { isSharedByMe, isSharedWithMe, leaveShare, openSharing } from "@/state/sharing";
import { currentUser } from "@/state/auth";
import { isProjectedType, permissionAtLeast, type Container, type ContainerAction } from "@note/protocol";
import {
    ChevronRight,
    ClipboardPaste,
    Copy,
    Link2,
    Loader2,
    LogOut,
    Pencil,
    Plus,
    Scissors,
    Palette,
    Settings2,
    Share2,
    Star,
    StarOff,
    Trash2,
    Upload,
    UserRound
} from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, ref, watch, type ComponentPublicInstance } from "vue";
import { configureExisting, creatableTypes, createInto } from "./create";
import { containerIcon, resolveIcon, typeIcon } from "./icons";
import {
    clearRenameRequest,
    focusRow,
    neighbourOf,
    pointerLeftRecently,
    renameRequestId,
    requestRename,
    rowBlurred,
    rowFocused,
    type DropPosition
} from "./state";
import {
    activeDrag,
    beginDrag,
    cancelSpring,
    dragging,
    dropIndicator,
    dragPayload,
    endDrag,
    leftElement,
    springLoaded
} from "@/state/drag";
import { addDropped, carriesExternalFiles, chooseFilesInto, fileDropTarget, fileTargetFor, readDrop } from "./uploads";
import { GUIDE_OFFSET, INDENT, ROW_GAP, rowBody, rowHeight } from "./flatten";
import { compact } from "@/state/compact";
import {
    anchorAt,
    clearMarks,
    isMarked,
    isOneOfSeveral,
    markRange,
    markedIds,
    removeMarked,
    toggleMark
} from "./selection";

/**
 * One line of the hierarchical sidebar (Note.md §6.2).
 *
 * It used to render its own children, which made the component tree the containment tree and made a
 * large level unaffordable — see `flatten.ts`. It now draws exactly one line, at the depth it is
 * given, and `ContainerTree` decides which lines exist.
 *
 * The dual behaviour is the part that is easy to get wrong: **the chevron expands, clicking anywhere
 * else opens the container** — unless the row *is* a place rather than a thing, in which case the two
 * gestures are the same one. See {@link open}.
 */
const props = defineProps<{
    container: Container;
    depth: number;
    /**
     * Where this row sits among its siblings, and how many there are. Only the flat list knows, and
     * without them a screen reader has nothing: the rows are no longer nested inside their parent.
     */
    position?: number;
    siblings?: number;
    /**
     * Renders the line an *open level* shows instead of children, with `container` being the level's
     * own container rather than the line's.
     *
     * It is this component rather than one of its own because of what that line does: the empty one is
     * the drop target for "inside this container", which used to be the indented box the children sat
     * in. That box is gone with the nesting, and its drop handlers are here — reusing them is what
     * keeps a deep, empty folder something a container can be dropped into.
     */
    placeholder?: "empty" | "pending";
    /**
     * Which of the sidebar's three trees this row is in (§6.2). It decides two things and nothing
     * else: what "open" is keyed by — a folder expanded in the favourites must not open the same
     * folder in the tree — and what dropping *between* two of these rows means, which in the
     * favourites is an ordering of somebody's shortcuts rather than a move in the containment tree.
     */
    scope?: TreeScope;
    /**
     * Drawn as the copy of an open row pinned at the top of the sidebar while its children scroll past
     * (`sticky.ts`), rather than as the row itself.
     *
     * The copy is this component so that it *is* the row to the hand: the same chevron, click, menu,
     * drag and drop. What it gives up is everything that would make it a second row to anything else —
     * it is not a `treeitem`, takes no focus, carries no `data-container-id` (every lookup of a row by
     * id must keep finding the one in the tree), answers no rename request and makes no offer to the
     * Delete key. A drop on it only ever means "into it": its siblings are not beside it on screen, so
     * a line above or below it would name a place nobody can see.
     */
    pinned?: boolean;
}>();

const emit = defineEmits<{
    /** A pinned copy asks for its real row to be brought to where the copy is (`SidebarRows`). */
    reveal: [];
}>();

const scope = computed<TreeScope>(() => props.scope ?? "tree");

/** This row's identity for the expansion set. See {@link rowKey}. */
const openKey = computed(() => rowKey(scope.value, props.container.id));

/**
 * A favourite as it sits in the favourites section: the top level of that list, and the only rows in
 * the sidebar whose *order* is a per-person setting rather than a place in a tree. Everything below
 * one is an ordinary tree row that happens to be reached from here.
 */
const isFavouriteRoot = computed(() => scope.value === "favourites" && props.depth === 0);

/**
 * A **link** row (§2.3): a second name for a container that lives somewhere else. Its place in the
 * tree is its own; everything else about it — the title, the icon, the children, what a click opens —
 * belongs to the container it points at, which is what {@link subject} resolves to.
 */
const linkTo = computed(() => props.container.linkTo);
const target = computed(() => (linkTo.value ? containersById.get(linkTo.value) : undefined));
const subject = computed(() => target.value ?? props.container);
/**
 * The id the *tree* is about: the children under this row, and what clicking it opens, both follow
 * the target through a link.
 *
 * Being open is **not** one of them. That belongs to the row — two rows naming one directory are two
 * rows, and expanding a link to Projects opening Projects itself as well is one row answering for
 * another somewhere else on screen.
 */
const treeId = computed(() => linkTo.value ?? props.container.id);
/** A link favourites its target: what is being pinned is the thing, not this second name for it. */
const favourited = computed(() => isFavourite(treeId.value));

// A link arrives with nothing but an id to point at; the row is drawn from what it points at.
watch(
    linkTo,
    (id) => {
        if (id && !containersById.has(id)) {
            void ensureContainer(id).catch(() => undefined);
        }
    },
    { immediate: true }
);

const isOpen = computed(() => expanded.has(openKey.value));
/**
 * The level this row opened is being listed — this row's own level, not anything about the tree.
 *
 * Drawn only once it has taken {@link slowAfterMs}: a listing that lands sooner, which is every one the
 * desktop answers from its copy and most on a good connection, draws nothing in between. A spinner
 * that flashes for a frame reads as something going wrong.
 */
const childrenPending = computed(() => levelPending(treeId.value));
const childrenSlow = slowWhile(() => childrenPending.value);
/** The same patience for the placeholder line under an open level that has nothing in it yet. */
const placeholderSlow = slowWhile(() => props.placeholder === "pending");
const expandable = computed(() => isExpandable(subject.value));
/**
 * Drawn as selected for either reason: the panes are showing this container, or the person has
 * marked the row by hand ({@link selection}). One appearance for the two, because they mean the same
 * thing to look at — "this row is what a gesture is about" — and a tree with two kinds of highlight
 * would have to explain the difference to be read at all.
 */
const isSelected = computed(() => selectedContainerId.value === props.container.id || isMarked(props.container.id));
const canEdit = computed(() => permissionAtLeast(props.container.permission, "edit"));

/** Whether files chosen from this row's "New…" would land in it rather than beside it. */
const takesFilesHere = computed(() => fileTargetFor(props.container) === props.container.id);
/** Which glyph this row shows — {@link containerIcon}, for the container the row stands for. */
const icon = computed(() => containerIcon(subject.value));

/** The row's colour, on the glyph rather than the row: hover, selection and the drop line own the background. */
const tint = computed(() => (subject.value.color ? { color: `var(--note-label-${subject.value.color})` } : undefined));
const title = computed(() => (linkTo.value ? (target.value?.title ?? "") : props.container.title));
const isDragging = computed(() => activeDrag.value?.containerId === props.container.id);

/**
 * A container that is pure structure — a directory, and anything else a plugin declares that way. It
 * holds things and has nothing of its own to show, so there is no view to open and no tab to put it
 * in; the row is a place in the tree rather than a document.
 */
const structural = computed(() => isStructural(subject.value.type));

/**
 * **Something other than the person looking at it decides this row's name and place** — a mirrored
 * mail, folder or thread, a wiki page, a RocketChat room or message, a section of a document.
 *
 * Rename, the appearance dialog, Cut and Delete come off the menu for one. Each of those was offered
 * on every row in the tree, and on these rows each was between useless and untrue: a renamed wiki
 * page was reverted by the next mirror pass, a custom icon on a RocketChat channel by the next, and
 * a renamed mail *stuck* — which is the worst of the three, because a message's title is its subject
 * line and everything downstream then read a subject the mail does not have.
 *
 * Asked of `container`, not `subject`. A **link** to a mirrored page is a row somebody put there
 * themselves: cutting or deleting it takes away that second name and touches nothing upstream, which
 * is the whole point of having one. Rename and appearance are already refused for a link on their own
 * grounds — a link wears its target's name — so following the link here would only take away the two
 * gestures a link exists to allow.
 */
const derived = computed(() => isDerived(props.container.type));

/* --- sharing (ADR 0112) -------------------------------------------------------------------------- */

/**
 * Whether this account owns the container the row is about — the one question every sharing decision
 * turns on. Asked of the **subject**, so a link offers to share what it points at rather than the
 * pointer, which is nobody's idea of a thing to share.
 */
const owned = computed(() => subject.value.ownerId === currentUser.value?.id);

/**
 * The two marks a shared row wears, and they are deliberately different glyphs rather than one in two
 * colours: "I let other people in here" and "somebody let me in here" are opposite facts, and a
 * sidebar is read at a glance.
 *
 * Both sit on the **top** of a share and not on its subtree. Everything inside a shared folder is
 * shared too, and marking all of it would put a badge on every row in the section; the folder's own
 * row is where the fact belongs, and it is above whatever a person is looking at.
 */
const sharedOut = computed(() => owned.value && isSharedByMe(subject.value.id));
/**
 * Not in the Shared section, where every row is under a heading naming the person who shared it. A
 * badge saying "shared with you" beside each one is the section's own title repeated per row.
 */
const sharedIn = computed(() => !owned.value && scope.value !== "shared" && isSharedWithMe(subject.value.id));

function openSharingDialog(): void {
    openSharing(subject.value.id);
}

/**
 * Not on a section or a code block.
 *
 * Those two rows have no content of their own — they name a range of the document above them
 * (`projectedContainerTypes`) — so a grant on one lets somebody through to a page whose text they
 * still may not read. The platform refuses to write it; this is why the item is not there to try.
 * The document one row up is what the person means, and its own Share… is a right-click away.
 */
const mayShare = computed(() => !isProjectedType(subject.value.type));

/**
 * Handing a share back, from the row that has it.
 *
 * Confirmed, unlike almost everything else on this menu, because it is the one action here that
 * cannot be undone from this side: getting it back means asking the person who shared it.
 */
async function leaveShared(): Promise<void> {
    const name = title.value || "this";
    if (
        await requestConfirmation(`Remove “${name}”?`, {
            description:
                "It stays where it is. You will not be able to open it again unless it is shared with you once more."
        })
    ) {
        await leaveShare(subject.value.id);
    }
}

/**
 * **Where the chevron is drawn**, which follows from what a click on the row already does.
 *
 * A row that is a *place* is toggled by clicking it anywhere, so the chevron is that gesture written
 * down and belongs in a column of its own at the left, where the eye reads the shape of the tree off a
 * stack of them. A row that is a *thing* with something inside it — a document with sections, a mail
 * account with folders — is opened by a click and expanded **only** by the chevron. Giving that
 * chevron the same column indents the row 20px past every leaf beside it and puts the loudest mark on
 * the row at the one control the row is not mainly about.
 *
 * So while such a row is closed the chevron is a badge in the bottom-right corner of the row's own
 * glyph, with a disc bitten out of the glyph behind it (`.note-icon-bite`) so that two drawings never
 * share one square. The row then lines up with its leaf siblings, and the badge says what it says
 * where a person is already looking.
 *
 * Opening it walks the chevron back into the column, unrotating the badge into the arrow an open row
 * has always worn while the bite closes behind it and the glyph and title slide across to make room.
 * That movement is the point: it is what makes the badge and the column chevron legible as one control
 * in two places rather than two controls that happen to look alike.
 */
const carriesBadge = computed(() => expandable.value && !structural.value);
const badged = computed(() => carriesBadge.value && !isOpen.value);

// --- opening and expanding --------------------------------------------------------------------

function open(event: MouseEvent): void {
    if (renaming.value) {
        return;
    }
    /**
     * **The two modified clicks, before anything else reads the event.**
     *
     * Neither opens anything, and that is the point of them: Ctrl and Shift are how a person builds a
     * set of rows to act on, and a tree that opened a tab for every row added to a selection of eleven
     * would leave eleven tabs behind. Neither expands a folder either, for the same reason.
     *
     * Before the `detail` check below, not after: a second Ctrl-click on the same row arrives with
     * `detail === 2` — the browser counts consecutive clicks at one spot whatever is held down — and
     * read in the old order it opened the container permanently instead of taking the row back out of
     * the marks.
     *
     * `metaKey` as well as `ctrlKey`, because Cmd is the modifier on macOS and Ctrl-click there is a
     * right-click the context menu answers.
     */
    if (event.shiftKey) {
        markRange(scope.value, props.container.id);
        return;
    }
    if (event.ctrlKey || event.metaKey) {
        toggleMark(scope.value, props.container.id);
        return;
    }
    // An unmodified click is the end of a selection: whatever was marked stops being marked, and this
    // row becomes the fixed end the next Shift-click measures a range from.
    anchorAt(scope.value, props.container.id);
    /**
     * **The second click of a double is handled here, not by a `dblclick` listener.**
     *
     * `detail` is the browser's own count of consecutive clicks at the same spot — the very number it
     * uses to decide whether to raise `dblclick` — so reading it costs nothing and is available on the
     * click that is already being handled. Two things follow, and both were wrong before.
     *
     * The row no longer **undoes itself**. `click` fires twice in a double-click and `dblclick` once,
     * so double-clicking a closed folder ran expand, then collapse, then open: the tab appeared and the
     * folder was shut again, having visibly opened on the way. Skipping the single-click action on the
     * second click is what "double-click opens it" has to mean for a gesture whose first half also does
     * something.
     *
     * And it no longer depends on `dblclick` surviving the first click's work. That event is only
     * raised if the second click lands on the same element; the first click here expands a level,
     * fetches its children and re-renders a virtual list, and anything that replaces the row under the
     * pointer in that window silently costs the gesture — which is exactly the "only works if it did
     * not decide to expand" that this is answering. A `click` is delivered to whatever is under the
     * pointer, carrying the count regardless.
     */
    if (event.detail >= 2) {
        openPermanently();
        return;
    }
    if (structural.value) {
        // Expand, do not open. Clicking a folder to be shown an empty pane titled after the folder is
        // the tree repeating itself in a worse place; the contents are already one chevron away, and
        // making the whole row that chevron is what "the top level is a directory" means further down.
        //
        // A row with nothing in it is not expandable and is not expanded by this click either. It
        // wears no chevron while closed — that is what "empty" looks like in the tree — and a click
        // that opened it anyway made the row disagree with itself: an arrow appeared over a level
        // holding nothing, and vanished again the moment the row was closed.
        select(props.container.id);
        if (expandable.value) {
            toggleExpanded(openKey.value, treeId.value);
        }
        return;
    }
    // Auto-reveal follows whatever tab this is about to open, and would scroll this row — the one
    // under the pointer — to bring it fully into view if it is clipped by the edge. That moves it out
    // from under a double-click in progress. See `noteTreeClick`.
    noteTreeClick(treeId.value);
    // A **preview** tab (§6.3): clicking down the tree is how a person looks for something, and it
    // must not leave twenty tabs behind. The tab becomes permanent when it is edited, double-clicked
    // or dragged — the VS Code rule.
    //
    // `exact`, like every other way out of the tree (ADR 0028): a row **is** the container, pointed at
    // by name in the one place that shows where everything lives, and answering it with the
    // application three levels above would make the tree lie about itself.
    void openContainer(treeId.value, { preview: true, exact: true });
}

/**
 * Double-click keeps the container open for good — the other half of the VS Code rule above, and the
 * reason renaming is not on this gesture. Reached from {@link open} on the second click rather than
 * from a `dblclick` listener; see the note there. A tree where double-clicking renames is a tree where the
 * ordinary way to open something puts you in an edit box you did not ask for; rename lives on the
 * context menu, where a destructive-ish action belongs.
 *
 * **A place opens too, if there is anything to open.** Single-clicking a directory expands it and
 * always will — that is what the row is mainly for — but a folder is also a thing you can *look at*,
 * and the directory plugin draws a listing for exactly that. So the second click is the way in, the
 * same gesture that makes any other row permanent. A structural type whose plugin draws nothing (a
 * calendar's month) is left alone: there would be nothing behind the door.
 */
function openPermanently(): void {
    if (renaming.value) {
        return;
    }
    void openContainer(treeId.value, { exact: true });
}

function toggle(): void {
    toggleExpanded(openKey.value, treeId.value);
}

// --- inline rename ----------------------------------------------------------------------------

const renaming = ref(false);
const draft = ref("");
const inputRef = ref<ComponentPublicInstance | null>(null);

async function startRename(): Promise<void> {
    if (!canEdit.value) {
        return;
    }
    draft.value = props.container.title;
    renaming.value = true;
    await nextTick();
    // The context menu moves focus as it unmounts, a frame after the select handler runs. Suppressing
    // that (see `onCloseAutoFocus`) is not enough on its own — the caret has to be placed after the
    // menu has finished tearing down, or the box is focused and then immediately blurred.
    await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    if (!renaming.value) {
        return;
    }
    const element = inputRef.value?.$el as HTMLInputElement | undefined;
    element?.focus();
    element?.select();
}

function commitRename(): void {
    if (!renaming.value) {
        return;
    }
    renaming.value = false;
    const title = draft.value.trim();
    if (title.length > 0) {
        void renameContainer(props.container.id, title);
    }
}

/**
 * Leaving the box commits — but only when it was the *user* who left it.
 *
 * A row is a live thing: a sibling arrives, a listing refreshes, the level re-sorts, and Vue moves
 * this node in the DOM. Moving a node blurs whatever was focused inside it, with no new focus target
 * and no gesture behind it. Treating that as "done typing" is what made a container created from the
 * sidebar keep the placeholder name: you were three letters in when a `containerChanged` frame
 * arrived, and the box committed "New document" and vanished.
 *
 * So a blur with nowhere to go and no recent click is read as the DOM moving, and the caret is taken
 * back. Clicking somewhere unfocusable — the empty space below the tree — also lands here with no
 * `relatedTarget`, which is why the click itself is what is checked rather than the target.
 */
function onBlur(event: FocusEvent): void {
    const element = inputRef.value?.$el as HTMLInputElement | undefined;
    const userLeft = event.relatedTarget !== null || pointerLeftRecently();
    if (!userLeft && renaming.value && element?.isConnected) {
        requestAnimationFrame(() => {
            if (renaming.value) {
                element.focus();
            }
        });
        return;
    }
    commitRename();
}

function cancelRename(): void {
    renaming.value = false;
}

// A row created from a sibling's context menu asks to be renamed as soon as it is mounted. The real
// row, never its pinned copy: the two would open a box each.
watch(
    renameRequestId,
    (id) => {
        if (id === props.container.id && !props.pinned) {
            clearRenameRequest(id);
            void startRename();
        }
    },
    { immediate: true }
);

// --- context menu -----------------------------------------------------------------------------

/** What may be created in here — a property of this container's *type*, not of this container. */
const types = computed<ContainerTypeDescriptor[]>(() => creatableTypes(subject.value.type));

/**
 * Closing the menu normally returns focus to the row that opened it. When the menu item's job was to
 * put the caret in a rename box — here and in "Rename" — that restore would immediately blur the box
 * and commit an empty edit, so it is suppressed for exactly that one close.
 */
const keepFocusOnClose = ref(false);

function onCloseAutoFocus(event: Event): void {
    if (keepFocusOnClose.value) {
        event.preventDefault();
        keepFocusOnClose.value = false;
    }
}

/**
 * Whether this row's type is one that was configured into existence (ADR 0010), and can therefore be
 * reconfigured. A link is excluded because a link has no configuration of its own — it has the
 * target's, and the target is where that question belongs.
 *
 * And only by its **owner** when the type holds a credential (ADR 0112): the configuration says where
 * the stored password goes, so changing it is the owner's, whatever level the row was shared at. The
 * server refuses anybody else; this just keeps the item out of a menu where it could only fail.
 */
const configurable = computed(() => {
    const descriptor = describeType(props.container.type);
    if (linkTo.value !== null || descriptor?.requiresConfiguration !== true) {
        return false;
    }
    return descriptor.secrets.length === 0 || props.container.ownerId === currentUser.value?.id;
});

async function configureFromMenu(): Promise<void> {
    await configureExisting(props.container);
}

/**
 * The owning plugin's own menu items for this type (ADR 0023).
 *
 * Read from the **subject**, so a link to a wiki offers the wiki's actions and runs them against the
 * wiki: an action is about a container, and a link is a second name for one rather than a thing with
 * actions of its own.
 */
const pluginActions = computed(() => actionsFor(subject.value.type));

function mayRun(action: ContainerAction): boolean {
    return permissionAtLeast(subject.value.permission, action.permission);
}

/**
 * Running one: ask if it says to, then hand it to the plugin's service through the platform.
 *
 * Everything expensive lives on the other side of this call and is expected to *keep* living there —
 * fetching a wiki takes minutes, and the answer here is "it started", not "it finished". So the toast
 * says what began rather than reporting a result the service has not got yet, and the work shows up
 * where it belongs: as rows appearing in the tree.
 */
async function runPluginAction(action: ContainerAction): Promise<void> {
    if (action.confirm && !(await requestConfirmation(action.name, { description: action.confirm }))) {
        return;
    }
    try {
        const result = (await api.callPlugin(pluginActions.value.pluginId, {
            containerId: subject.value.id,
            action: action.id,
            permission: action.permission
        })) as { message?: unknown; ok?: unknown } | undefined;
        const message = typeof result?.message === "string" ? result.message : action.name;
        // A service that answers `ok: false` did the asking and found something in the way — no PDF
        // behind that record, nothing to fetch — which is neither an error to throw nor a success to
        // announce. It is the one convention this contract has beyond "say something".
        if (result?.ok === false) {
            toast.warning(message);
            return;
        }
        toast.success(message);
    } catch (error) {
        toast.error(`${action.name} failed`, {
            description: error instanceof Error ? error.message : String(error)
        });
    }
}

const appearanceOpen = ref(false);

async function saveAppearance(patch: { icon?: string | null; color?: LabelColor | null }): Promise<void> {
    await setAppearance(props.container.id, patch);
}

async function createChild(descriptor: ContainerTypeDescriptor): Promise<void> {
    keepFocusOnClose.value = true;
    if (!(await createInto(treeId.value, descriptor))) {
        keepFocusOnClose.value = false;
    }
}

// --- clipboard ----------------------------------------------------------------------------------

/**
 * Cut, copy and the two pastes, as this row answers them. A paste lands *inside* a row that holds
 * things and *beside* one that does not: a document is not a place, and offering to paste into one
 * would be offering something that cannot happen.
 */
const pasteInto = computed(() => (structural.value ? treeId.value : props.container.parentId) ?? undefined);
const canCopy = computed(() => isCopyable(subject.value.type) && linkTo.value === null);
const pasteAllowed = computed(() => canPaste(pasteInto.value));
const pasteLinkAllowed = computed(() => canPasteLink(pasteInto.value));

async function pasteHere(): Promise<void> {
    if (pasteInto.value) {
        await paste(pasteInto.value);
    }
}

async function pasteLinkHere(): Promise<void> {
    if (pasteInto.value) {
        await pasteLink(pasteInto.value);
    }
}

async function renameFromMenu(): Promise<void> {
    if (props.pinned && !compact.value) {
        // The box belongs in the real row: the copy is not a place the caret can live, and it may stop
        // being drawn the moment the list moves. Brought into view first, so it exists to be asked.
        emit("reveal");
        requestRename(props.container.id);
        return;
    }
    if (compact.value) {
        // A phone's row is too narrow for a box and scrolls under the keyboard; it asks in a dialog.
        if (!canEdit.value) {
            return;
        }
        const title = await requestName("Rename", { initial: props.container.title });
        if (title !== undefined && title !== props.container.title) {
            void renameContainer(props.container.id, title);
        }
        return;
    }
    keepFocusOnClose.value = true;
    void startRename();
}

/**
 * **What a delete has to ask about, and why almost nothing does** (ADR 0123).
 *
 * The rule this file already stated in two places, made one rule: *ask when the delete cannot be
 * undone from here.* {@link leaveShared} is confirmed because getting a share back means asking the
 * person who gave it; an ordinary delete is not, because the server puts it in the trash and a dialog
 * on every delete is a dialog nobody reads.
 *
 * Three things fall outside that, and they are the whole list:
 *
 * - **A type that holds a credential** — a mail account, a wiki, a chat server. The container can be
 *   restored and the password cannot: it is destroyed when the delete happens rather than when the
 *   trash is finally emptied, because "deleted" and "the credential is still sealed on the server for
 *   another week" should not both be true. Signing in again is the cost, and it is said beforehand.
 * - **A type that deletes outright** — `link` — where there is no trash entry to come back from.
 * - **A row with something inside it**, which is not about recoverability but about what is being
 *   agreed to: the agent's own delete already makes this distinction, and for the same reason —
 *   "Delete “Archive”" and "Delete “Archive” and everything in it" are different questions, and only
 *   one of them can be answered from the row you are looking at.
 *
 * Returned as one question rather than a chain of them, so the keyboard and the menu item cannot
 * drift apart: {@link deleteSelf} is the only caller of either.
 */
function deleteQuestion(): { question: string; description: string; confirmLabel: string } | undefined {
    const name = title.value || "this";
    if (deletesImmediately(props.container.type)) {
        return {
            question: `Delete “${name}”?`,
            description:
                "This is a link — a second name for something that stays where it is. Deleting it " +
                "removes the name only, and it does not go to the trash.",
            confirmLabel: "Delete"
        };
    }
    if (holdsSecrets(props.container.type)) {
        return {
            question: `Delete “${name}”?`,
            description:
                "The stored password is deleted now and cannot be restored — you will have to sign " +
                "in to this account again. Everything else goes to the trash and can be restored " +
                "from Settings.",
            confirmLabel: "Delete account"
        };
    }
    if (props.container.hasChildren) {
        return {
            question: `Delete “${name}” and everything inside it?`,
            description: "It all goes to the trash together, and can be restored from Settings.",
            confirmLabel: "Delete"
        };
    }
    return undefined;
}

async function deleteSelf(): Promise<void> {
    // A marked row is not deleted on its own: the selection is what the gesture is about, and the
    // question it asks names the count rather than this row's title. `removeMarked` asks its own.
    if (isOneOfSeveral(props.container.id)) {
        await removeMarked();
        return;
    }
    const ask = deleteQuestion();
    if (ask && !(await requestConfirmation(ask.question, ask))) {
        return;
    }
    // The row is about to stop existing. The toast carries the offer to take it back, and the focus
    // goes to whatever row takes its place, so the keyboard keeps working — `Mod+Z` included.
    const title = props.container.title.trim() || "Untitled";
    const neighbour = neighbourOf(props.container.id);
    await asOneGesture(`Deleted “${title}”`, () => removeContainer(props.container.id), { offer: true });
    await focusRow(neighbour);
}

/* --- the keyboard --------------------------------------------------------------------------------- */

/**
 * **`Delete` deletes the row the tree has the focus on**, and this is the row's half of it: the chord
 * itself is registered by the shell (`lib/shell-bindings.ts`) like every other global key, because the
 * one listener that sees a keystroke before a plugin's editor does is that one.
 *
 * What the row publishes is therefore an offer rather than a handler — {@link rowFocused} — and the
 * same offer the context menu makes: nothing derived, because a mirrored row's name and place are
 * somebody else's and deleting one locally is a lie the next mirror pass corrects (see
 * {@link derived}), and nothing without `edit`. A **link** is deletable and deletes the link, which is
 * the row and not the container it names — the whole reason the shell asks the focused *row* instead
 * of reading `selectedContainerId`, which on a link row is the target.
 *
 * The confirmation — when there is one — is {@link deleteQuestion}'s, and it is the same one the menu
 * item gets, because both go through {@link deleteSelf}. That was the point of the old note here
 * ("asking twice for the keyboard while the mouse deletes on one click would only teach that the two
 * are different actions"), and it still holds: what changed is that *some* deletes now ask, not that
 * the two doors ask differently.
 */
const deletable = computed(() => canEdit.value && !derived.value);

/**
 * `focusin` rather than `focus`: the row is focusable itself, but so are the chevron and the rename
 * box inside it, and a click on the chevron leaves the focus there — with `focus` the tree would then
 * be pointing at no row at all, a step after the user last touched one.
 *
 * The rename box is the exception, and it has to be: while it holds the caret, `Delete` is a text
 * edit. Registering the row for it would have the shell's capture-phase listener eat the key on the
 * way past and delete the container somebody was in the middle of naming.
 */
/**
 * **Whether the keyboard walked the focus here**, which is the whole of whether this row draws a ring.
 *
 * `:focus-visible` is meant to answer that and does not: Chrome re-evaluates it the instant a **bare
 * modifier** goes down — its heuristic is "was the last input keyboard-like", and a lone Shift is — so
 * a row clicked with the mouse grew a 1px inset ring the moment Shift was pressed and kept it after
 * Shift came up. Measured 2026-09-06: no ring after the click, `box-shadow: … 0 0 0 1px inset` in the
 * brand colour while Shift was held, and the same afterwards.
 *
 * Which would be a small thing if the ring were not **the same blue as the drop indicator** — `--ring`
 * is `var(--brand)` — so what it reads as is the sidebar offering a drop nobody asked for, on a row
 * nothing is being dragged to. And Shift is not an idle keystroke here: it is half of the range
 * selection, so the ring appeared during the one gesture it was most confusing during.
 *
 * {@link focusWasWalkedHere} is the shell's existing answer to this exact question (ADR 0018): true
 * only when the last thing the user did was press a key that *moves the focus* — Tab, the arrows,
 * Home/End. A press is not one, and neither is any other key, so the focus an overlay hands back on
 * its way out does not count either.
 *
 * A clock over the last pointer press was the first attempt and is not good enough: Tab out of a row
 * and straight back in, within a third of a second of the click that focused it, is a walked focus
 * that would draw nothing.
 */
const focusWalkedHere = ref(false);

function onFocusIn(): void {
    if (props.pinned) {
        return;
    }
    focusWalkedHere.value = focusWasWalkedHere();
    if (renaming.value) {
        return;
    }
    rowFocused({
        id: props.container.id,
        // A marked row answers for the selection, which may contain rows this one's permission says
        // nothing about — `removeMarked` reports each refusal as it reaches it.
        canDelete: () => !renaming.value && (isOneOfSeveral(props.container.id) || deletable.value),
        remove: () => void deleteSelf()
    });
}

function onFocusOut(): void {
    if (!props.pinned) {
        rowBlurred(props.container.id);
    }
}

// A row that goes away while it has the focus — deleted, moved, or its parent collapsed — gets no
// blur, and the offer would outlive the row that made it. A pinned copy made no offer, and a copy
// coming and going as the list scrolls must not withdraw the one its real row made.
onBeforeUnmount(() => {
    if (!props.pinned) {
        rowBlurred(props.container.id);
    }
});

// --- drag and drop ----------------------------------------------------------------------------

const dropPosition = dropIndicator<DropPosition | undefined>(undefined);

/**
 * **How far out of its own box a row answers a drag.**
 *
 * A row does not fill the strip it is drawn in. There is a 2px gap above and below it, the gutter its
 * level is indented by, and one such gutter again for every level above that — all of it space the
 * *boxes* own rather than the rows. So a pointer crossing from one row to the next, or drifting a few
 * pixels to the left of a nested one, left the rows entirely, and the level it landed in offered the
 * only thing a level can offer: "inside this container", drawn as a ring around the whole indented
 * box. Between two rows that lasts two pixels. The result was a drag down the tree flashing a large
 * outline on and off between every pair of rows, and never showing the insertion line at the one place
 * a person aims for — the boundary between two things.
 *
 * The strips are given back to the rows: while something is being carried, each row's hit area grows
 * by a pixel top and bottom and reaches left across every gutter to the edge of the tree, so that every
 * point beside a row belongs to it and answers with a line. Nothing moves and nothing is drawn — the
 * reach is a transparent pseudo-element, and it is inert unless a drag is in flight, so clicking and
 * right-clicking in the indentation still mean what they meant.
 *
 * The two numbers are the layout below: `px-1.5` on the tree, and `ml-3.5` + the rule + `pl-1.5` on
 * each level's box.
 */
const GUTTER = 6;
const reach = computed(() => `${-(GUTTER + INDENT * props.depth)}px`);

/**
 * How far in this row is drawn, and where the guide rules beside it fall.
 *
 * Both used to be structural: every level was a box with `ml-3.5 border-l pl-1.5`, so a row never had
 * to know its own depth and the rule down each level's left edge was simply that box's border. A
 * virtualised tree has no boxes to nest — the rows are one flat list so that only the visible ones
 * need to exist — so the same 21px per level is a margin here, and each rule is a hairline drawn down
 * the centre of the chevron that opened the level (`GUIDE_OFFSET`), which is what the nested tree's
 * border happened to line up with and what this one has to line up with on purpose.
 */
const indent = computed(() => `${INDENT * props.depth}px`);
const guides = computed(() => Array.from({ length: props.depth }, (_, level) => `${GUIDE_OFFSET + INDENT * level}px`));

/**
 * A held finger opens **this** row's menu and not the tree's as well.
 *
 * `ContainerTree` wraps the whole rows container in a `ContextMenuTrigger` of its own, so that the
 * empty run under the last row is the top level and can be right-clicked into. Every row is inside
 * it. reka opens a context menu on touch by timing a `pointerdown`, and a `pointerdown` on a row
 * reaches both triggers — so a long press opened the row's ten-item menu **and** the tree's
 * three-item one, one on top of the other.
 *
 * Invisible until now: both were drawn at the point that was pressed, one over the other, and read as
 * a single menu with an odd first item. Drawn as panels at the bottom edge they are two panels.
 *
 * The mouse needs none of this — reka's `contextmenu` handler stops its own event, so a right-click
 * has always opened one — which is why this is narrowed to touch rather than stopping every
 * `pointerdown` a row sees. Measured both ways, at both widths, before and after.
 */
function onPointerDown(event: PointerEvent): void {
    if (event.pointerType === "touch") {
        event.stopPropagation();
        pressedAt = { x: event.clientX, y: event.clientY };
    }
}

/**
 * **A held finger is both this row's menu and the start of dragging it**, as on Android's home screen:
 * the menu opens while the finger is still down, and if the finger then carries the row away, the
 * menu gets out of the way of where it is going.
 *
 * Opening is reka's long press, at Android's own long-press timeout rather than reka's 700ms. On a
 * phone Chrome then starts its touch drag-and-drop under the open menu, and the drag works — the one
 * thing missing was the menu going away, which left the panel and its dim over the rows the row was
 * being dropped on. (DevTools' touch emulation is not a phone here: it ends its drag the moment the menu
 * mounts, so a hold there can open the menu or drag, not both. Measured, 2026-10-01.)
 *
 * Closing waits for the drag to be a drag — {@link DRAG_SLOP} from where the finger came down — and
 * never comes sooner than {@link MIN_SHOWN_MS} after the menu appeared, so a hold that turns straight
 * into a drag does not flash the panel up and away. It is instant once it comes, without the exit
 * animation: reka holds `pointer-events: none` on the page until the menu has gone, and the dim is in
 * the way.
 *
 * **What it may not assume**, because the first version did and closed nothing on an Android device:
 * the order (Chrome on Android opens the menu on its `contextmenu` and starts the drag only once the
 * finger moves, so `dragstart` can come after the menu as easily as before it), or a position on
 * `drag` (where Chrome reports 0,0 for its last event and a platform may for every one). So the
 * starting point is the `pointerdown`'s, every drag event that does carry a position is measured —
 * `dragstart` itself, the row's `drag`, and the document's `dragover`, which the drop targets depend
 * on and is the one a platform cannot leave blank — and a drag that has said nowhere where it is by
 * the time it started is taken at its word: a drag.
 */
const LONG_PRESS_MS = 500;
const DRAG_SLOP = 16;
const MIN_SHOWN_MS = 150;

/** When this row's menu opened, while it is open — reka's `ContextMenuRoot` reports it, and has no `open` to set. */
let menuOpenedAt: number | undefined;
/** Where the finger came down on this row. */
let pressedAt: { x: number; y: number } | undefined;
/** A drag from this row is under way, and has not yet closed the menu. */
let heldDrag = false;
/** That drag began without saying where — so only the drag itself can say it moved. */
let unplaced = false;
let closing: ReturnType<typeof setTimeout> | undefined;

function onMenuOpen(open: boolean): void {
    menuOpenedAt = open ? performance.now() : undefined;
    // The menu came after a drag that could not be measured: the drag is the move.
    if (open && heldDrag && unplaced) {
        giveWay();
    }
    if (!open) {
        clearTimeout(closing);
        closing = undefined;
    }
}

/** The way the panel's own drag closes it: an Escape to the content, which reka answers. */
function closeMenu(): void {
    closing = undefined;
    for (const content of document.querySelectorAll<HTMLElement>("[data-slot=context-menu-content][data-state=open]")) {
        content.style.setProperty("animation", "none", "important");
        content.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true, cancelable: true })
        );
    }
}

/** The drag has moved: the menu goes, as soon as it has been seen. */
function giveWay(): void {
    if (menuOpenedAt === undefined || closing) {
        return;
    }
    heldDrag = false;
    closing = setTimeout(closeMenu, Math.max(0, MIN_SHOWN_MS - (performance.now() - menuOpenedAt)));
}

/** Measures one drag event against where the finger came down. A position of 0,0 is no position. */
function onDragMoved(event: DragEvent): void {
    if (!heldDrag || (event.clientX === 0 && event.clientY === 0)) {
        return;
    }
    unplaced = false;
    if (menuOpenedAt === undefined || !pressedAt) {
        return;
    }
    if (Math.hypot(event.clientX - pressedAt.x, event.clientY - pressedAt.y) >= DRAG_SLOP) {
        giveWay();
    }
}

onBeforeUnmount(() => {
    clearTimeout(closing);
    document.removeEventListener("dragover", onDragMoved, true);
});

function onDragStart(event: DragEvent): void {
    if (renaming.value) {
        event.preventDefault();
        return;
    }
    heldDrag = true;
    unplaced = event.clientX === 0 && event.clientY === 0;
    document.addEventListener("dragover", onDragMoved, true);
    if (unplaced) {
        // Nowhere to measure from: the platform's own drag gesture is the evidence of a move.
        giveWay();
    } else {
        onDragMoved(event);
    }
    /**
     * **A drag of a marked row carries the whole selection**, and a drag of any other row is that row
     * alone — which means dropping the marks first, the way every file manager does. Picking up
     * something outside the selection is how a person abandons it; leaving it standing would put the
     * marked rows back on screen after a drop that had nothing to do with them.
     */
    const several = isOneOfSeveral(props.container.id);
    if (!several) {
        clearMarks();
    }
    // The row grabbed goes first: it is the one the drop indicator is computed against, and the one
    // whose title the drag image carries.
    const carried = several
        ? [props.container.id, ...markedIds.value.filter((id) => id !== props.container.id)]
        : [props.container.id];
    const label = several ? `${carried.length} items` : props.container.title;
    // Deliberately *not* gated on `canEdit`. Dragging a row is not by itself a move: the same gesture
    // opens the container in a pane and embeds it in a document, and both of those need only the right
    // to read it. The one destination that mutates the tree is another row, and `isValidDrop` refuses
    // a source the dragger may not edit — so the permission is checked where it actually applies.
    beginDrag(
        event,
        { origin: "tree", containerId: props.container.id, containerIds: several ? carried : undefined },
        label
    );
}

function onDragEnd(): void {
    heldDrag = false;
    unplaced = false;
    document.removeEventListener("dragover", onDragMoved, true);
    endDrag();
    dropPosition.value = undefined;
}

/**
 * A drop is only offered where it could actually succeed: the top and bottom quarters of a row
 * reorder within its parent, the middle moves into it, and anything that would make a container its
 * own descendant is not a target at all.
 */
function isValidDrop(position: DropPosition, dragged: string, linkOnly: boolean): boolean {
    return favouriteOrdering(position, dragged) || dropInto(position, dragged, linkOnly) !== undefined;
}

/**
 * Whether dropping here would place something in the **favourites list** rather than in a tree.
 *
 * Between two favourites is the one boundary in the sidebar that is not a place in a containment
 * tree: it is an order somebody chose, per person, over shortcuts to containers that live elsewhere
 * (§6.4). So the gesture that everywhere else reorders siblings here adds a favourite — or moves one
 * that is already in the list — and it is offered for anything that can be dragged, because anything
 * can be a favourite.
 *
 * Dropping *into* a favourite is deliberately left alone. That row names a real container, and
 * putting something inside it is the ordinary move the rest of this file describes.
 */
function favouriteOrdering(position: DropPosition, dragged: string | undefined): boolean {
    return isFavouriteRoot.value && position !== "inside" && dragged !== undefined;
}

/**
 * What a drop here would actually do, or nothing if it would do nothing.
 *
 * Two outcomes, and which one it is comes from the containment rules (§2.3) rather than from the
 * gesture: a container the destination will hold is **moved** into it, and one it will not — a chat
 * outside its folder, a table outside a document — leaves a **link** instead, if its type allows one.
 * Deciding it here rather than at the drop means the row can say which of the two it is offering
 * before the mouse comes up.
 */
function dropInto(
    position: DropPosition,
    dragged: string,
    linkOnly: boolean
): { parentId: string; link: boolean } | undefined {
    if (dragged === props.container.id || dragged === treeId.value) {
        return undefined;
    }
    // A link is a leaf wherever it appears: dropping *into* one would mean dropping into whatever it
    // points at, several folders away, which is not what the row under the pointer says.
    const parentId = position === "inside" ? (linkTo.value ? undefined : props.container.id) : props.container.parentId;
    if (!parentId) {
        // A shared root: there is no parent to reorder within, and its place among the other roots is
        // somebody else's business. Dropping *into* it is still offered, which is the branch above.
        return undefined;
    }
    // The rule itself is `state/placement.ts`'s — an open directory files a drop by the same one, and
    // the two must agree about what a drag is offering. What is left here is which container a
    // position on *this row* means.
    return placeInside(parentId, dragged, linkOnly);
}

/**
 * Which of the three a drop on this row would be — and, when that one cannot happen, what to offer
 * in its place.
 *
 * The middle of a row means "into it", but a great many rows cannot hold what is being dragged: a
 * document is not a place, and a folder may refuse this type. Offering nothing there left the middle
 * half of every such row dead, so a drag that had to pass over one to get anywhere read as "you
 * cannot put this in the sidebar at all", and landing the drop meant hunting for the quarter-height
 * strip at the row's edge. A refused "inside" now falls back to the edge the pointer is nearer: an
 * insert directly above or below *this* row.
 *
 * The fallback stops there, deliberately. Walking up the ancestors for some level that would take the
 * drop is how a gesture aimed at one row lands three levels away, in a place the pointer never
 * touched — if this row's own level will not have it, the answer is no.
 */
function positionFor(event: DragEvent): DropPosition | undefined {
    const drag = activeDrag.value;
    // `null` is a tab with no container behind it; nothing here has anything to do with one.
    const dragged = drag?.containerId ?? undefined;
    if (!drag || !dragged) {
        return undefined;
    }
    const linkOnly = drag.origin !== "tree";
    if (props.pinned) {
        return isValidDrop("inside", dragged, linkOnly) ? "inside" : undefined;
    }
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;
    const candidate: DropPosition = ratio < 0.25 ? "before" : ratio > 0.75 ? "after" : "inside";
    if (isValidDrop(candidate, dragged, linkOnly)) {
        return candidate;
    }
    if (candidate !== "inside") {
        // An edge with nothing to order against — a shared root has no siblings of its own — still
        // offers the container itself.
        return isValidDrop("inside", dragged, linkOnly) ? "inside" : undefined;
    }
    // "before" and "after" stand or fall together (both reorder within this row's parent), so the
    // half the pointer is in picks which line to draw, and one check answers for both.
    const beside: DropPosition = ratio < 0.5 ? "before" : "after";
    return isValidDrop(beside, dragged, linkOnly) ? beside : undefined;
}

/**
 * A drag from outside the browser — files from the desktop (§6.2). It is recognised by the `Files`
 * flavour rather than by the absence of a payload, because a drag that started in another tab
 * of the same app looks like an external drag from here too, and only one of the two carries bytes.
 *
 * Files always go *into* a container, never between two rows: "before" and "after" are about sort
 * order among siblings, and a file that has not been created yet has no place in that order to argue
 * about. Which container is {@link fileTargetFor}'s answer — this row when it holds files, the one it
 * is in when it does not — and the ring goes on that one, wherever it is drawn.
 */
const droppingFiles = computed(() => fileDropTarget.value === props.container.id);

function onDragOver(event: DragEvent): void {
    if (carriesExternalFiles(event.dataTransfer)) {
        const target = fileTargetFor(props.container);
        fileDropTarget.value = target;
        if (!target) {
            return;
        }
        event.preventDefault();
        if (target === props.container.id) {
            springOpen();
        }
        if (event.dataTransfer) {
            // `copy`, not `move`: the file stays on the desktop. A file drag arrives with
            // `effectAllowed: "all"`, so `copy` is in it — but a drop target whose `dropEffect` is
            // outside `effectAllowed` is refused silently, with no event and no error, so this pair
            // is worth reading twice before changing either half.
            event.dataTransfer.dropEffect = "copy";
        }
        return;
    }

    const position = positionFor(event);
    dropPosition.value = position;
    springOpen();
    if (!position) {
        return;
    }
    // Without preventDefault the browser treats the row as a non-target and never fires `drop`.
    event.preventDefault();
    if (event.dataTransfer) {
        // A drop that leaves a link behind is a `copy` — the container itself does not go anywhere,
        // and the pointer says so before the mouse comes up. Pinning a favourite is the same answer
        // for the same reason: nothing in any tree moves.
        const over = activeDrag.value;
        const outcome = over?.containerId ? dropInto(position, over.containerId, over.origin !== "tree") : undefined;
        const pinning = favouriteOrdering(position, over?.containerId ?? undefined);
        event.dataTransfer.dropEffect = pinning || outcome?.link ? "copy" : "move";
    }
}

/**
 * Resting a drag on a closed row opens it (`springLoaded`).
 *
 * Which is the only way to reach a directory that is three levels down while holding something: the
 * alternative is to drop what you are carrying, open the tree, and pick it up again. The row does not
 * *select* — hovering is not a click — it only reveals what is inside, and moving away before the
 * timer is up cancels it.
 */
function springOpen(): void {
    if (!expandable.value || isOpen.value) {
        return;
    }
    springLoaded(`row:${openKey.value}`, toggle);
}

/**
 * `dragleave` bubbles and fires on the way between this row's own children — the chevron, the icon,
 * the label — so taking the indicator down on every one of them is what made it flicker across a row
 * rather than sit still on it (`leftElement`).
 */
function onDragLeave(event: DragEvent): void {
    if (!leftElement(event)) {
        return;
    }
    dropPosition.value = undefined;
    // The row being entered has already said where its files go, and says it again on its next
    // `dragover` — both before anything is painted — so this only ever clears a ring for real when
    // the drag leaves the tree.
    fileDropTarget.value = undefined;
    cancelSpring(`row:${openKey.value}`);
}

async function onDrop(event: DragEvent): Promise<void> {
    event.preventDefault();

    if (carriesExternalFiles(event.dataTransfer)) {
        // Read before anything is awaited: the transfer is emptied when this handler returns.
        const dropped = readDrop(event.dataTransfer);
        const target = fileTargetFor(props.container);
        fileDropTarget.value = undefined;
        dropPosition.value = undefined;
        if (target) {
            await addDropped(target, await dropped);
        }
        return;
    }

    const drag = dragPayload(event);
    // `null` is a tab with no container behind it; nothing here has anything to do with one.
    const dragged = drag?.containerId ?? undefined;
    const position = dropPosition.value;
    dropPosition.value = undefined;
    endDrag();
    if (!drag || !dragged || !position) {
        return;
    }
    /**
     * Everything the drag is carrying, in the order it was picked up — one container for an ordinary
     * drag, and the whole marked run for a multiple one (`selection.ts`). The row that was grabbed is
     * first, which is what makes the loops below land the selection in the order the tree showed it.
     */
    const carried = drag.containerIds ?? [dragged];
    // Whatever was marked has landed somewhere; leaving the marks up would highlight rows in a place
    // they are no longer in.
    clearMarks();
    if (favouriteOrdering(position, dragged)) {
        // The favourites are a list of ids in a user setting, so "where" is an index among the rows
        // of *this* section — not a sort key among somebody's children.
        const at = favourites.value.findIndex((favourite) => favourite.id === props.container.id);
        const base = at < 0 ? undefined : at + (position === "after" ? 1 : 0);
        for (const [offset, id] of carried.entries()) {
            await addFavouriteAt(subjectOf(id), base === undefined ? undefined : base + offset);
        }
        return;
    }
    /**
     * **One drop is one gesture**, however many rows it carried. Without this a selection of three
     * dropped into a folder is three entries on the undo stack and three toasts, and taking it back
     * means pressing Ctrl-Z once per row — which is not what the person did. A single row is left to
     * `place`, which names itself ("Moved “Notes”") better than a count could.
     */
    const asTheDrop = async (run: () => Promise<void>): Promise<void> =>
        carried.length > 1 ? asOneGesture(`Moved ${carried.length} items`, run, { offer: true }) : run();

    if (position === "inside") {
        await asTheDrop(async () => {
            for (const id of carried) {
                // Asked per container rather than once for the row: a folder that will hold a document
                // may still refuse a chat, so a mixed selection is part moved and part linked, and part
                // of it may be refused outright. Each answer is that container's own.
                const outcome = dropInto(position, id, drag.origin !== "tree");
                if (outcome) {
                    await place(outcome, id);
                }
            }
        });
        return;
    }
    /*
     * Between two rows: they go in one after another, keeping the order they were marked in.
     *
     * **The index is recounted for each of them**, against the level as it stands at that moment — the
     * server computes a sort key against the siblings *without* the container being moved, so the
     * count has to be taken the same way, and the previous `place` has already refreshed the level it
     * is taken from.
     *
     * `offset` is added only on the `after` side, and that asymmetry is the arithmetic rather than a
     * special case. Dropping *before* this row, the row itself moves down as things pile up in front
     * of it, so the recount alone puts each next container behind the last. Dropping *after* it, the
     * row does not move — every container would land in the one slot immediately behind it, and the
     * selection would arrive reversed.
     */
    await asTheDrop(async () => {
        for (const [offset, id] of carried.entries()) {
            const outcome = dropInto(position, id, drag.origin !== "tree");
            if (!outcome) {
                continue;
            }
            const siblings = childrenOf(outcome.parentId).filter((sibling) => sibling.id !== id);
            const targetIndex = siblings.findIndex((sibling) => sibling.id === props.container.id);
            await place(
                outcome,
                id,
                targetIndex < 0 ? undefined : targetIndex + (position === "after" ? 1 + offset : 0)
            );
        }
    });
}

/**
 * What a drag is really about: a link's target, and otherwise the container itself.
 *
 * A favourite of a link would be a shortcut to a shortcut, and it would break the first time somebody
 * tidied the tree — the same reasoning the context menu's "Add to favourites" already follows.
 */
function subjectOf(dragged: string): string {
    return containersById.get(dragged)?.linkTo ?? dragged;
}

// --- dropping in the space this row's children occupy -------------------------------------------

/**
 * An open row's children sit in an indented box, and that box is wider and taller than they are. That
 * space is the inside of *this* container, the same way the run below the last row is the inside of
 * the top level — but it is not a row, so `ContainerTree` used to read a drag over it as "the empty
 * space of the tree" and offer the top level, however deep the space belonged. Dropping beside a
 * six-levels-down child moved it to the root.
 *
 * So the box takes its own drops, at the level it is actually drawn: into this container, never past
 * it. `ContainerTree` skips anything inside one of these for the same reason.
 *
 * What is left for it to answer is smaller than it sounds. The strips *beside* the rows are the rows'
 * own during a drag ({@link reach}), because a point level with a row means that row and not its
 * parent. This is the rest: chiefly the "Empty" line of a level that is open and has nothing in it,
 * which is the one place a deep, empty folder can be dropped into at all.
 */
const droppingInChildren = dropIndicator(false);

/**
 * This line's own space, and not a row's.
 *
 * It used to ask about `container-children`, the indented box a level's children sat in — which no
 * longer exists, so the question was silently always answered "no" and an empty level stopped taking
 * drops entirely. The line drawn in the children's place is the box's successor, and since it holds
 * no rows, being inside it is the whole test.
 */
function overOwnChildSpace(event: DragEvent): boolean {
    if (!(event.target instanceof Element)) {
        return true;
    }
    return event.target.closest("[data-slot=container-placeholder]") === event.currentTarget;
}

function onChildrenDragOver(event: DragEvent): void {
    if (!overOwnChildSpace(event)) {
        droppingInChildren.value = false;
        return;
    }
    if (carriesExternalFiles(event.dataTransfer)) {
        const target = fileTargetFor(props.container);
        fileDropTarget.value = target;
        if (!target) {
            return;
        }
        event.preventDefault();
        if (event.dataTransfer) {
            event.dataTransfer.dropEffect = "copy";
        }
        return;
    }
    const over = activeDrag.value;
    const outcome = over?.containerId ? dropInto("inside", over.containerId, over.origin !== "tree") : undefined;
    if (!outcome) {
        droppingInChildren.value = false;
        return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = outcome.link ? "copy" : "move";
    }
    droppingInChildren.value = true;
}

function onChildrenDragLeave(event: DragEvent): void {
    if (leftElement(event)) {
        droppingInChildren.value = false;
    }
}

async function onChildrenDrop(event: DragEvent): Promise<void> {
    droppingInChildren.value = false;
    if (!overOwnChildSpace(event)) {
        return;
    }
    event.preventDefault();
    // The tree's own handler is an ancestor of this line and answers with "the top level". Guarding
    // there is not enough on its own: both handlers would run and the later move would win, which is
    // a race rather than a rule.
    event.stopPropagation();

    if (carriesExternalFiles(event.dataTransfer)) {
        const dropped = readDrop(event.dataTransfer);
        const target = fileTargetFor(props.container);
        fileDropTarget.value = undefined;
        if (target) {
            await addDropped(target, await dropped);
        }
        return;
    }

    const drag = dragPayload(event);
    // `null` is a tab with no container behind it; nothing here has anything to do with one.
    const dragged = drag?.containerId ?? undefined;
    endDrag();
    const outcome = drag && dragged ? dropInto("inside", dragged, drag.origin !== "tree") : undefined;
    if (!dragged || !outcome) {
        return;
    }
    await place(outcome, dragged);
}
</script>

<template>
    <!--
        The line an open level shows in place of children. It is drawn at the children's depth and,
        when the level is empty, takes the drop that the indented box used to take.
    -->
    <div
        v-if="placeholder"
        class="relative"
        data-slot="container-placeholder"
        :data-dropping="droppingInChildren || undefined"
        @dragenter="onChildrenDragOver"
        @dragover="onChildrenDragOver"
        @dragleave="onChildrenDragLeave"
        @drop="onChildrenDrop"
    >
        <span
            v-for="guide in guides"
            :key="guide"
            aria-hidden="true"
            class="absolute top-0 w-px bg-border"
            :style="{ left: guide, height: `${rowHeight}px` }"
        />
        <div
            class="flex items-center rounded-md"
            :class="droppingInChildren && 'ring-1 ring-brand ring-inset'"
            :style="{ marginLeft: indent, height: `${rowBody}px` }"
        >
            <template v-if="placeholder === 'pending'">
                <Skeleton v-if="placeholderSlow" class="ml-2 h-3 w-24" />
            </template>
            <p v-else class="px-2 text-xs text-muted-foreground">Empty</p>
        </div>
    </div>

    <!--
        The accessible name is set explicitly: a treeitem element contains its own subtree, so without
        a label its computed name would be every descendant's title concatenated.

        `aria-level` was always here; what is new is that it is the *only* record of depth, because the
        rows are siblings in the DOM now rather than nested. The guide rules beside the row are the
        visual half of the same fact.
    -->
    <!-- A pinned copy is none of that: it is drawn in a layer the tree's semantics do not reach. -->
    <div
        v-else
        :role="pinned ? undefined : 'treeitem'"
        class="relative"
        :aria-label="pinned ? undefined : title || 'Untitled'"
        :aria-expanded="!pinned && expandable ? isOpen : undefined"
        :aria-selected="pinned ? undefined : isSelected"
        :aria-level="pinned ? undefined : depth + 1"
        :aria-posinset="pinned ? undefined : position"
        :aria-setsize="pinned ? undefined : siblings"
    >
        <span
            v-for="guide in guides"
            :key="guide"
            aria-hidden="true"
            class="absolute top-0 w-px bg-border"
            :style="{ left: guide, height: `${rowHeight}px` }"
        />
        <ContextMenu :press-open-delay="LONG_PRESS_MS" @update:open="onMenuOpen">
            <ContextMenuTrigger as-child>
                <!--
                    A focusable row is what puts the *row* under the keyboard when it is clicked. A
                    row was unfocusable, so a click landed on the nearest thing that was — the tree's
                    scroll viewport — and `Delete` had a sidebar to act on but no row.

                    `0` on every row, so Tab walks the tree the way it walked the chevrons before them
                    — see `SidebarRows`, which answers Tab itself because the row after the last one
                    rendered does not exist to tab to. A **placeholder** line is not a row anybody can
                    land on: it is a level's "loading…" or "nothing here", drawn by this component
                    because it owns the level's drop target, and it names no container.

                    The ring is inset because the row is drawn inside a scroll box that clips it: an
                    outset ring on the first row is cut off along the top edge and reads as the row
                    being cropped rather than as focus.
                -->
                <!--
                    `scroll-mt` is the room the pinned rows above will take once this row is scrolled
                    to (`--pinned-clearance`, set per line by `SidebarRows`), so `scrollIntoView` and
                    the browser's own focus scrolling do not park it underneath its own parent.
                -->
                <div
                    v-tooltip.delayed="title"
                    :data-slot="pinned ? 'container-row-pinned' : 'container-row'"
                    :tabindex="pinned ? undefined : placeholder ? -1 : 0"
                    class="group relative flex cursor-pointer scroll-mt-[var(--pinned-clearance,0.5rem)] scroll-mb-2 items-center gap-2 rounded-md px-2 text-sm outline-none select-none hover:bg-accent/75"
                    :class="[
                        // Only for a focus the keyboard actually walked here — see `focusWalkedHere`.
                        focusWalkedHere && 'focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset',
                        isSelected && 'bg-accent text-accent-foreground',
                        isDragging && 'opacity-50',
                        (dropPosition === 'inside' || droppingFiles) && 'ring-1 ring-brand ring-inset',
                        // The strips around the row are its own only while something is being carried:
                        // no drag, no pseudo-element, and a click in the indentation still misses.
                        dragging &&
                            `before:absolute before:-inset-y-px before:-right-1.5 before:left-(--row-reach) before:content-['']`
                    ]"
                    :style="{ '--row-reach': reach, marginLeft: indent, height: `${rowBody}px` }"
                    :data-container-id="pinned ? undefined : container.id"
                    :data-pinned-id="pinned ? container.id : undefined"
                    :data-dropping-files="droppingFiles || undefined"
                    draggable="true"
                    @pointerdown="onPointerDown"
                    @click="open"
                    @focusin="onFocusIn"
                    @focusout="onFocusOut"
                    @dragstart="onDragStart"
                    @drag="onDragMoved"
                    @dragend="onDragEnd"
                    @dragenter="onDragOver"
                    @dragover="onDragOver"
                    @dragleave="onDragLeave"
                    @drop="onDrop"
                >
                    <!--
                        `ROW_GAP`, so that "after this row" and "before the next one" — the same
                        insertion point, reached from either side of one 2px gap — draw one line in
                        one place. See `DropLine`.
                    -->
                    <DropLine
                        v-if="dropPosition === 'before' || dropPosition === 'after'"
                        orientation="horizontal"
                        :side="dropPosition === 'before' ? 'start' : 'end'"
                        :gap="ROW_GAP"
                    />

                    <!--
                        The glyph, and the chevron that lives on it.

                        Only a row that has something in it gets a chevron, and only that row pays for
                        one: a blank square holding the column open on every leaf indents the whole
                        tree by a chevron it does not have. Rows at one level line up by their text
                        when they are all leaves, which is the common case.

                        The chevron is positioned against the glyph rather than laid out beside it, so
                        that the badge and the column arrow are one element that moves (see
                        {@link badged}) instead of two that swap. `ml-5` is the column it moves into —
                        20px, which is the 16px button less its old half-pixel-out margins either side,
                        plus the row's `gap-2`; and `-left-5` is that same column measured back from
                        the glyph, so the arrow lands exactly where it has always been drawn.

                        **The whole glyph is the button** while the badge is on it. The badge is drawn
                        at two-thirds — a 10px target in a 32px row is a target that gets missed — so
                        the button keeps its full 16px square and lays it over the icon rather than
                        over the badge alone. The glyph and the mark in its corner are one thing to the
                        eye and are one thing to the hand: clicking the icon expands, clicking the
                        title opens, which is the split the row was already making, drawn where a
                        person can see it.

                        **And the target is everything left of the title**, not the 16px square that is
                        drawn. A 16px control in a 32px row leaves half the row's height beside it
                        dead, and the padding and the gap either side of it are places the hand
                        naturally lands — a click two pixels above the chevron opened the container
                        instead of expanding it, which is the wrong half of the split and the one that
                        costs a tab. So the button carries a transparent `::before` that reaches to the
                        row's own edge, the full height of the row, and right to where the text begins.
                        It moves with the button: while the badge is on the glyph the button already
                        covers it, and while the chevron is out in its column the reach crosses the
                        glyph and the gap to arrive at the same place. Nothing is drawn and nothing is
                        laid out — it is a hit area, over the icon it shares the space with.
                    -->
                    <span
                        class="relative flex size-4 shrink-0 items-center justify-center transition-[margin] duration-200 ease-out"
                        :class="expandable && !badged && 'ml-5'"
                    >
                        <component
                            :is="icon"
                            class="size-4 shrink-0 text-muted-foreground"
                            :class="[carriesBadge && 'note-icon-bite', badged && 'note-icon-bite--taken']"
                            :style="tint"
                        />

                        <button
                            v-if="expandable"
                            type="button"
                            tabindex="-1"
                            class="absolute top-0 -left-5 flex size-4 items-center justify-center rounded-sm text-muted-foreground transition-transform duration-200 ease-out before:absolute before:-left-2 before:content-[''] hover:text-foreground"
                            :class="[
                                badged ? 'translate-x-5 before:-right-2' : 'before:-right-7',
                                compact ? 'before:-inset-y-3.5' : 'before:-inset-y-2'
                            ]"
                            :aria-label="isOpen ? `Collapse ${title}` : `Expand ${title}`"
                            @click.stop="toggle"
                            @dblclick.stop
                        >
                            <!-- The badge's own place in the corner, then: the button covers the
                                 glyph, and the arrow inside it moves to the corner of what the button
                                 covers. `stroke-width` climbs as it shrinks, so the badge keeps the
                                 weight of the arrow it came from instead of thinning to a hairline. -->
                            <ChevronRight
                                class="size-4 transition-[rotate,scale,translate,stroke-width] duration-200 ease-out"
                                :class="[
                                    isOpen && 'rotate-90',
                                    badged && 'translate-x-[5px] translate-y-[5px] scale-[0.68] [stroke-width:3]'
                                ]"
                            />
                        </button>
                    </span>

                    <Input
                        v-if="renaming"
                        ref="inputRef"
                        v-model="draft"
                        class="h-6 px-1 py-0 text-sm"
                        aria-label="Container name"
                        @click.stop
                        @dblclick.stop
                        @keydown.enter.prevent="commitRename"
                        @keydown.esc.prevent="cancelRename"
                        @blur="onBlur"
                    />
                    <span v-else class="truncate">{{ title || "Untitled" }}</span>

                    <!-- A link says so at the end of the row: the title and the icon are the target's,
                         so without this the row is indistinguishable from the container itself. -->
                    <Link2
                        v-if="linkTo"
                        class="ml-auto size-3.5 shrink-0 text-muted-foreground"
                        aria-label="Link"
                        data-testid="container-link-badge"
                    />

                    <!--
                        And a share says so, in the same place and for the same reason: without it a
                        folder other people are working in looks exactly like one nobody has ever
                        seen. Two glyphs rather than one, because the two facts are opposites — the
                        arrow leaves, the person arrives — and `ml-auto` only on the first mark in the
                        row so that a link and a share sit together at the end rather than at two
                        different ends.
                    -->
                    <!--
                        `tabindex="-1"`, and `role="img"` with it: **Chrome puts a named `<svg>` in the
                        tab order** even with no `tabindex` of its own, so these two marks were two tab
                        stops each — inside a row, after the row itself, on a widget whose whole
                        keyboard contract is one stop per section and the arrows inside it. The row's
                        other glyphs are not stops because they carry no accessible name; these do,
                        deliberately, because "somebody else can see this" is worth announcing. Being
                        announced and being landed on are different things.
                    -->
                    <Share2
                        v-if="sharedOut"
                        v-tooltip="'You share this with other people'"
                        class="size-3.5 shrink-0 text-muted-foreground"
                        :class="!linkTo && 'ml-auto'"
                        role="img"
                        tabindex="-1"
                        aria-label="Shared by you"
                        data-testid="shared-by-me-badge"
                    />
                    <UserRound
                        v-else-if="sharedIn"
                        v-tooltip="`Shared with you`"
                        class="size-3.5 shrink-0 text-muted-foreground"
                        :class="!linkTo && 'ml-auto'"
                        role="img"
                        tabindex="-1"
                        aria-label="Shared with you"
                        data-testid="shared-with-me-badge"
                    />

                    <Loader2
                        v-if="childrenSlow"
                        class="size-3.5 shrink-0 animate-spin text-muted-foreground"
                        :class="!linkTo && !sharedOut && !sharedIn && 'ml-auto'"
                        aria-hidden="true"
                        data-testid="row-loading"
                    />
                </div>
            </ContextMenuTrigger>

            <!--
                `note-phone-sheet`: on a phone this menu is a panel at the bottom edge rather than a
                box at the finger (`@note/ui/base.css`). It is the longest menu in the product —
                twelve items, plus one entry per creatable type and one per plugin action — and it is
                opened by holding a row, so the point it would otherwise open at is under the hand
                that opened it. The submenu comes with it, or "New…" would drill down into a flyout.
            -->
            <ContextMenuContent
                class="note-phone-sheet w-56"
                @close-auto-focus="onCloseAutoFocus"
                @pointer-down-outside="noClickThrough"
            >
                <ScrollArea
                    class="scroll-area-bounded"
                    style="--scroll-area-bound: var(--note-sheet-body, calc(70vh - 3rem))"
                >
                    <ContextMenuSub>
                        <!-- `gap-2` because the sub-trigger, unlike the item, does not space its icon itself. -->
                        <ContextMenuSubTrigger class="gap-2" :disabled="!canEdit">
                            <Plus class="size-4 text-muted-foreground" />
                            New…
                        </ContextMenuSubTrigger>
                        <ContextMenuSubContent class="note-phone-sheet w-52">
                            <ScrollArea
                                class="scroll-area-bounded"
                                style="--scroll-area-bound: var(--note-sheet-body, calc(70vh - 3rem))"
                            >
                                <!--
                            `text-muted-foreground` spelled out, on every one of these. The menu item
                            mutes its icons with `[&_svg:not([class*='text-'])]`, and lucide puts the
                            icon's own name in its class list — so `lucide-file-text` matched the
                            escape hatch, and "Document" was the one entry in the list drawn in full
                            black. The same trap waits for any icon with "text" in its name.
                        -->
                                <ContextMenuItem
                                    v-for="descriptor in types"
                                    :key="descriptor.type"
                                    @select="createChild(descriptor)"
                                >
                                    <component :is="typeIcon(descriptor)" class="size-4 text-muted-foreground" />
                                    {{ descriptor.label }}
                                </ContextMenuItem>
                                <div v-if="types.length === 0" class="px-2 py-1.5 text-sm text-muted-foreground">
                                    Nothing can be added here
                                </div>
                                <!--
                            A drop's other door, for a phone, which has no drag (`chooseFilesInto`). Only
                            where the files would land in this row: "New…" is about what goes inside it.
                        -->
                                <template v-if="takesFilesHere">
                                    <ContextMenuSeparator />
                                    <ContextMenuItem
                                        data-testid="row-menu-files"
                                        @select="chooseFilesInto(container.id)"
                                    >
                                        <Upload class="size-4 text-muted-foreground" />
                                        Files…
                                    </ContextMenuItem>
                                </template>
                            </ScrollArea>
                        </ContextMenuSubContent>
                    </ContextMenuSub>
                    <!--
                    The plugin's own items (ADR 0023), directly under "New…" because they are the
                    reason somebody opened this menu on a mirrored container — and, since `derived`
                    took rename, appearance, cut and delete off these rows, very nearly the only
                    reason. "Fetch the whole history" is what *this* row does; the rest of the menu is
                    what any row does.
                -->
                    <template v-if="pluginActions.actions.length > 0">
                        <ContextMenuSeparator />
                        <ContextMenuItem
                            v-for="action in pluginActions.actions"
                            :key="action.id"
                            v-tooltip="action.description"
                            :disabled="!mayRun(action)"
                            @select="runPluginAction(action)"
                        >
                            <component :is="resolveIcon(action.icon)" class="size-4 text-muted-foreground" />
                            {{ action.name }}
                        </ContextMenuItem>
                    </template>
                    <ContextMenuSeparator />
                    <ContextMenuItem v-if="!derived" :disabled="!canEdit" @select="cutToClipboard(container.id)">
                        <Scissors class="size-4 text-muted-foreground" />
                        Cut
                    </ContextMenuItem>
                    <!--
                    Hidden rather than greyed on a derived row, where it can never come back: every
                    such type is `copyable: false`, because a second copy of a mirror is a copy of
                    nothing. Paste and its reference below stay, greyed, because those two are about
                    the clipboard rather than about this row — the answer changes as soon as somebody
                    copies something.
                -->
                    <ContextMenuItem v-if="!derived" :disabled="!canCopy" @select="copyToClipboard(container.id)">
                        <Copy class="size-4 text-muted-foreground" />
                        Copy
                    </ContextMenuItem>
                    <ContextMenuItem :disabled="!pasteAllowed" @select="pasteHere">
                        <ClipboardPaste class="size-4 text-muted-foreground" />
                        {{ clipboardTitle ? `Paste “${clipboardTitle}”` : "Paste" }}
                    </ContextMenuItem>
                    <ContextMenuItem :disabled="!pasteLinkAllowed" @select="pasteLinkHere">
                        <Link2 class="size-4 text-muted-foreground" />
                        Paste reference
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem v-if="!derived" :disabled="!canEdit || linkTo !== null" @select="renameFromMenu">
                        <Pencil class="size-4 text-muted-foreground" />
                        Rename
                    </ContextMenuItem>
                    <!-- Only for a type that had to be configured to exist: a mail account, a chat server.
                     Everything else has nothing to ask. -->
                    <ContextMenuItem v-if="configurable" :disabled="!canEdit" @select="configureFromMenu">
                        <Settings2 class="size-4 text-muted-foreground" />
                        Configure…
                    </ContextMenuItem>
                    <ContextMenuItem
                        v-if="!derived"
                        :disabled="!canEdit || linkTo !== null"
                        @select="appearanceOpen = true"
                    >
                        <Palette class="size-4 text-muted-foreground" />
                        Appearance…
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <!--
                    Sharing, on every row (§3.5). The item is the same door whoever opens it and the
                    dialog decides what it shows: the owner edits the list, everybody else reads it —
                    which is worth having on a row you do not own, because "who else can see this"
                    is a question about something you are looking at.
                -->
                    <ContextMenuItem v-if="mayShare" @select="openSharingDialog">
                        <Share2 class="size-4 text-muted-foreground" />
                        {{ owned ? "Share…" : "Sharing…" }}
                    </ContextMenuItem>
                    <!--
                    And the recipient's one write: giving a share back. Only on the row where the
                    share begins — leaving from halfway down a shared folder would be asking for a
                    grant to be taken off a container that never had one.
                -->
                    <ContextMenuItem v-if="sharedIn" @select="leaveShared">
                        <LogOut class="size-4 text-muted-foreground" />
                        Remove from shared with me
                    </ContextMenuItem>
                    <!-- Offered on every row, including one somebody else shared: a favourite is this
                     person's shortcut and needs no permission over what it points at. -->
                    <ContextMenuItem @select="toggleFavourite(treeId)">
                        <component :is="favourited ? StarOff : Star" class="size-4 text-muted-foreground" />
                        {{ favourited ? "Remove from favourites" : "Add to favourites" }}
                    </ContextMenuItem>
                    <ContextMenuItem v-if="!derived" variant="destructive" :disabled="!canEdit" @select="deleteSelf">
                        <Trash2 class="size-4" />
                        Delete
                    </ContextMenuItem>
                </ScrollArea>
            </ContextMenuContent>
        </ContextMenu>

        <ContainerAppearanceDialog v-model:open="appearanceOpen" :container="subject" @save="saveAppearance" />
    </div>
</template>
