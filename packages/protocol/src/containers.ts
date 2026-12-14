import { z } from "zod";
import { userSummarySchema } from "./auth.js";
import { blobSchema } from "./blobs.js";
import { idSchema } from "./ids.js";
import { queryBoolean } from "./query.js";

/**
 * Containers are the only content unit in Note. A document, a mail message, a
 * directory and a diagram differ in their `type` and in which plugin manages them — not in kind.
 */

/**
 * Ordered from weakest to strongest; the index in this array *is* the comparison.
 *
 * There were four of these until 1.0.0: `comment` sat between `view` and `edit` and was enforced
 * everywhere it appeared, and nothing in the product ever wrote one, because nothing in the product
 * has comments. A level nobody can grant and nobody can be refused by is not a permission, it is a
 * row in an enum — so it went, along with the dialog entry that had to explain it. Commenting brings
 * it back as one enum value, one migration and one entry in {@link shareableLevels}.
 */
export const permissionLevels = ["view", "edit", "admin"] as const;
export type PermissionLevel = (typeof permissionLevels)[number];

/** Whether a level grants at least what is required; no level grants nothing. */
export function permissionAtLeast(actual: PermissionLevel | undefined, required: PermissionLevel): boolean {
    if (!actual) {
        return false;
    }
    return permissionLevels.indexOf(actual) >= permissionLevels.indexOf(required);
}

/**
 * The levels a share may be given, which is **not** every level that exists.
 *
 * `admin` is missing on purpose. A share travels down the containment tree and confers the level it
 * names on everything under it, and `admin` is the one level that reads as authority over the thing
 * rather than access to it — so an `admin` grant is the shape somebody would reach for when they
 * meant "let them run this folder", and would then be surprised by what it does not do. Ownership is
 * what runs a subtree, ownership never changes hands.
 *
 * So a share says `view` or `edit`, and that is the whole of it. `admin` is still read back and
 * enforced where it appears — {@link aclGrantSchema} knows every level in the ladder, and the dialog
 * shows a grant it did not make as what it is rather than pretending it is not there.
 */
export const shareableLevels = ["view", "edit"] as const;
export type ShareableLevel = (typeof shareableLevels)[number];

/**
 * How a container is being asked to appear. `full` is a tab, `embed` is inside somebody else's page,
 * `sidebar` is a listing — and `reference` is the odd one out: a badge naming the container, which
 * the **shell** draws itself. A plugin is never asked to render it, because what a reference looks
 * like is a property of the product rather than of the thing referred to; it is a render mode all the
 * same, so that a host with an id and an element needs no second API to show one.
 */
export const renderModes = ["full", "embed", "sidebar", "reference"] as const;
export type RenderMode = (typeof renderModes)[number];

/**
 * The one drag-and-drop flavour in the product (ADR 0012).
 *
 * Everything that can be picked up — a row in the sidebar, a tab, a block inside a document — carries
 * this, and every drop target reads this. What a drop *does* is decided by where it lands and never by
 * where it started, which is what lets a heading be dropped into another document, a tab onto the file
 * tree, and a row into a new pane without any of those six halves knowing about each other.
 *
 * It lives in the protocol rather than in the shell because both ends of a drag can be plugin code,
 * and a shared constant is the only thing that makes them agree.
 */
export const CONTAINER_DRAG_TYPE = "application/x-note-container";

/**
 * A second flavour, carried beside {@link CONTAINER_DRAG_TYPE} by a drag that picked up a **block** of a
 * document — a card, a table, a heading with its section — and by nothing else.
 *
 * Its whole job is to be legible during `dragover`, when only the flavours are: a target that drops a
 * reference by default (a page, a table cell) still has to embed a block that is being *moved*, or
 * carrying a card into the cell below it would turn it into a badge. The value is meaningless; the
 * payload is the container flavour's.
 */
export const BLOCK_DRAG_TYPE = "application/x-note-block";

/**
 * Where a drag was picked up from.
 *
 * Carried so that a source can recognise its own drag coming back — a block dropped in the document
 * it came from is a reorder, and in any other document it is an embed — and **never** so that a
 * target can refuse a source.
 */
export const dragOrigins = ["tree", "tab", "block"] as const;
export type DragOrigin = (typeof dragOrigins)[number];

export const containerDragSchema = z.object({
    origin: z.enum(dragOrigins),
    /**
     * Null only for a `tab` with nothing behind it — the start page, or the agent before its first
     * message. Such a drag can be moved between panes and is not a container anybody can embed.
     */
    containerId: idSchema.nullable(),
    /**
     * Every container this drag is about, when it is about more than one — a run of rows marked in the
     * sidebar and picked up together.
     *
     * Absent for the ordinary drag of a single thing, which is why {@link containerId} stays and is
     * not merely the first of these: a target that has never heard of a multiple drag still reads the
     * one field it always read and does the right thing with the row the person actually grabbed. That
     * row is also first here, so a target that *does* understand the list agrees with one that does
     * not about which container is the subject.
     */
    containerIds: z.array(idSchema).min(1).max(500).optional(),
    /**
     * Set when `origin` is `tab`: which tab, so a drop on a strip can reorder rather than reopen.
     *
     * **Not** an `idSchema`. A tab id is minted by the layout document (ADR 0008) and looks like
     * `tab-87wn3a-3`; validating it as a uuid rejected every tab drag, and because the decoder
     * answers "not one of ours" rather than throwing, the failure was silent.
     */
    tabId: z.string().min(1).max(200).optional(),
    /**
     * Set when `origin` is `block`: the document the block was taken from, and its range within that
     * document's source.
     *
     * Both are for the *source* document's own use. Dragging a block **never moves text between
     * documents** — a drop in another page embeds the block's container, or references it with shift,
     * and the original stays exactly where it was. Cutting and pasting is how text moves. So the range
     * is only ever read by the editor the block came from, to reorder within one page, and the
     * document id is what tells the two cases apart.
     */
    block: z
        .object({
            documentId: idSchema,
            from: z.number().int().min(0),
            to: z.number().int().min(0),
            /**
             * This drag, told apart from every other one. Minted at `dragstart` by the editor the
             * block came from, and read back by that same editor when a target says it has taken it.
             *
             * **A document id does not name an editor.** Every cell of a table reports the *table's*
             * id, so a `documentId` and a range together match all of them at once — which is
             * survivable only while the answer is needed *during* the drag, when the editor holding
             * the block can be recognised by the `dragstart` it just saw. It is not: a drop waits on
             * the platform to say whether the container may be embedded, and `dragend` has long since
             * fired by the time the answer comes. So the arming outlives the gesture, and this is what
             * makes that safe.
             */
            dragId: z.string().min(1).max(64).optional()
        })
        .optional()
});

export type ContainerDrag = z.infer<typeof containerDragSchema>;

/**
 * The payload as it rides on `dataTransfer`.
 *
 * JSON rather than a bare id, because a drag now says more than "this container". Note that
 * `getData` reads as **empty during `dragover`** — only the flavour is legible there — so a target
 * that must draw an indicator before the drop reads the shell's own ref instead and uses this on the
 * drop itself. That is a browser rule, not a design choice.
 */
export function encodeContainerDrag(drag: ContainerDrag): string {
    return JSON.stringify(drag);
}

/**
 * Reads the payload back. A bare container id is still accepted and read as a drag from the tree:
 * that was the format before ADR 0012, and being lenient here costs one branch and means a drag that
 * started in a plugin built against the old shape still lands somewhere sensible.
 */
export function decodeContainerDrag(text: string): ContainerDrag | undefined {
    const trimmed = text.trim();
    if (trimmed === "") {
        return undefined;
    }
    if (idSchema.safeParse(trimmed).success) {
        return { origin: "tree", containerId: trimmed };
    }
    try {
        const parsed = containerDragSchema.safeParse(JSON.parse(trimmed));
        return parsed.success ? parsed.data : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The colours a container or a workspace may be tagged with.
 *
 * A closed set of *names*, not free colour. The shell holds one pair of tokens per name — one for
 * each theme — so the choice stays legible in both, which a hex picked in one of them does not. It
 * also keeps a sidebar looking like one system rather than like sixteen million.
 */
export const labelColors = ["slate", "red", "amber", "green", "teal", "blue", "violet", "pink"] as const;
export type LabelColor = (typeof labelColors)[number];
export const labelColorSchema = z.enum(labelColors);

export const containerSchema = z.object({
    id: idSchema,
    type: z.string().min(1).max(120),
    pluginId: z.string().min(1).max(200),
    parentId: idSchema.nullable(),
    /** Fractional index among siblings. The client needs it to reorder without a round trip. */
    sortKey: z.string(),
    title: z.string(),
    /** Lucide icon name, or null to use the container type's default. */
    icon: z.string().nullable(),
    /** Palette name, or null for no colour. Resolved per theme by the shell. */
    color: labelColorSchema.nullable(),
    ownerId: idSchema,
    /** Type-specific settings for containers that must be configured on creation (mail account, wiki URL). */
    config: z.record(z.string(), z.unknown()).nullable(),
    /**
     * Set on a **link**: the container this row is a second name for. A link has a place in the tree
     * of its own and nothing else — its title, its icon and its content are the target's, so the
     * client resolves them from the target rather than reading them here.
     */
    linkTo: idSchema.nullable(),
    /**
     * Whether the sidebar should offer an expander. Cheap to compute for local children; for plugins
     * that page their children (mail, chat) it is a claim, not a promise, and expanding may yield none.
     */
    hasChildren: z.boolean(),
    /** The requesting user's effective permission. Never absent: an unreadable container is not returned. */
    permission: z.enum(permissionLevels),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    /**
     * **When the thing this container stands for was made, where it is really from** — and null for
     * everything that is really from here (ADR 0184).
     *
     * A mirrored container has two pairs of dates and they answer different questions. `createdAt`
     * and `updatedAt` above are this instance's: when the row was written and when it last changed
     * here. For a chat message imported this afternoon out of a room somebody opened in 2019, both
     * say this afternoon, which is true and is never what anybody meant by "when was this".
     *
     * So the source's own dates are carried, by the plugin that knows them: a message's sent time, a
     * mail's date, the timestamp of a wiki page's first revision. Null where there is no other
     * system — a document written here has one set of dates and they are the ones above.
     *
     * {@link shownCreatedAt} and {@link shownUpdatedAt} are the rule for choosing between them, and
     * nothing a person reads should choose differently.
     *
     * **Defaulted rather than required**, which is not a detail: the desktop copy parses every answer
     * it stores with this very schema, and an answer written by a server older than these columns —
     * one already in its response cache, or a copy pointed at an instance that has not been upgraded
     * — has neither field. Required, it would fail to parse, and the row would degrade from a
     * container the copy can answer with to a container it has merely heard of.
     */
    sourceCreatedAt: z.iso.datetime().nullable().default(null),
    /**
     * When it last changed where it is really from: an edited message's edit, a wiki page's newest
     * revision. Null where the source has no such fact, which is most of them — a mail is not edited
     * after it is sent, and its `sourceCreatedAt` is the whole of what it has.
     */
    sourceUpdatedAt: z.iso.datetime().nullable().default(null),
    deletedAt: z.iso.datetime().nullable(),
    /**
     * **Which revision of the row this is**: `container.rev`, its place on the instance's clock (ADR
     * 0103), which the database moves on every write to the row.
     *
     * What lets a reader tell an older copy of a row from a newer one when they arrive out of order.
     * They do: a live push carries no watermark, and a catch-up page read before a change can be
     * delivered after that change's live frame, so a window that applied rows as they came put the
     * older one back over the newer (2026-12-14). A reader holding a row with a higher `rev` keeps it.
     *
     * Only the **row** moves it. A grant does not — `permission` is the reader's, worked out from the
     * ACL — and neither does a child arriving, so two answers with the same `rev` may still differ in
     * `permission` and `hasChildren`, and the later one is the one to keep.
     *
     * **Optional, and for ever.** An older server sends none, and the desktop copy stores answers
     * with this schema; a reader that is missing either side applies the row as it always did.
     */
    rev: z.number().int().nonnegative().optional()
});

export type Container = z.infer<typeof containerSchema>;

/** The two dates of anything this rule can be applied to: a container DTO, or a row out of a store. */
export interface DatedLikeContainer {
    createdAt: string;
    updatedAt: string;
    sourceCreatedAt?: string | null;
    sourceUpdatedAt?: string | null;
}

/**
 * When it was made, as a person means it: the source's date where there is one, ours otherwise.
 *
 * One function rather than a `??` at each call site, because there are a dozen call sites across
 * three processes — the shell, the server's index, the desktop copy — and a date filter that picks
 * differently from the date beside the row is a search that lies about its own results.
 */
export function shownCreatedAt(container: DatedLikeContainer): string {
    return container.sourceCreatedAt ?? container.createdAt;
}

/**
 * When it last changed, as a person means it — and the fallback in the middle is the one that earns
 * this its own function.
 *
 * A mail has a sent date and no edit date, so "when did this last change" is the sent date and not
 * the afternoon it was mirrored. Falling straight through to `updatedAt` would put every message of
 * a nine-year import at the top of "most recently changed", which is the failure this whole pair of
 * columns exists to remove.
 */
export function shownUpdatedAt(container: DatedLikeContainer): string {
    return container.sourceUpdatedAt ?? container.sourceCreatedAt ?? container.updatedAt;
}

export const createContainerRequestSchema = z.object({
    /**
     * The id to give it, when the caller already has one.
     *
     * Two callers do, and both are the desktop app (ADR 0045). A container made while disconnected
     * has an id the moment it is made, because the tree document and every embed referring to it are
     * written with it; and a **restore** into a fresh installation has to preserve ids, because every
     * embed, reference and link in this product *is* an id — a restore that renumbered would come
     * back as a tree full of broken cards.
     *
     * Left out by everything else. The platform's own `uuidv7()` is what you get, and it is what you
     * want: a client-chosen id is a client choosing where a row sorts in every index that leads with
     * it, which is not a decision a browser should be making for a database.
     */
    id: idSchema.optional(),
    type: z.string().min(1).max(120),
    parentId: idSchema.nullable(),
    title: z.string().max(1000).default(""),
    icon: z.string().max(120).nullable().default(null),
    config: z.record(z.string(), z.unknown()).nullable().default(null),
    /**
     * Makes this a link to another container instead of a container of its own. Only `type: "link"`
     * takes one, and the target must be readable by whoever is asking: a link is a way to reach
     * something, and one to something you cannot read is a way to find out that it exists.
     */
    linkTo: idSchema.nullable().default(null),
    /**
     * The source's own dates, for a container that stands for something in another system (ADR 0184).
     *
     * Set by the mirror that is writing the row, because it is the only participant that knows them:
     * the platform sees a container being created now and has no way to tell that what is in it was
     * said in 2019. Left out by everything a person makes here, which is why they default to null
     * rather than to the platform's own clock — a document written today is not "sourced" from
     * anywhere, and a null says that much more clearly than a copy of `createdAt` would.
     *
     * Optional rather than defaulted to null, so that the dozen callers inside this repo that build
     * a request literally — the agent's `create_container`, the seeds, the chat service — say nothing
     * about a system they have never heard of.
     *
     * They are a *claim by the writer* and nothing validates them beyond being instants: the
     * alternative is the platform second-guessing the one participant that has read the upstream.
     * The agent cannot set them at all — `create_container` passes only what a type's `agentSchema`
     * declares, and no manifest declares these.
     */
    sourceCreatedAt: z.iso.datetime().nullable().optional(),
    sourceUpdatedAt: z.iso.datetime().nullable().optional(),
    /**
     * The container's markdown, written before anybody is told it exists.
     *
     * Only for a type whose content is markdown the platform writes (`document@1`), and refused
     * otherwise. It exists for a mirror: creating a message and then writing its text was two
     * requests, the change event went out between them, and every window that read the new container
     * straight away read it empty — a chat message arrived blank and filled in two seconds later.
     * The same text a `PUT /api/containers/:id/content` would write, with the same limit.
     */
    content: z.string().max(4_000_000).optional(),
    /**
     * The container's first content document, as a Loro update in base64 — `content` for a type whose
     * layout is its plugin's own (ADR 0223).
     *
     * A pasted markdown table is the reason. Making a `table@1` was a create, then a subscribe to the
     * document just made, then the cells: three round trips, the middle one asking the server for a
     * document it had created empty a moment before. With the cells in the create, a table is one
     * request and is never seen empty by anybody.
     *
     * Not with `content`, not for a link, not for a type the platform writes itself
     * (`serverAuthored`), and from a plugin service only for its own types — the rule
     * `PUT /api/containers/:id/crdt` keeps. The same limit as that route, too.
     */
    crdt: z.string().min(1).max(8_000_000).optional()
});

export type CreateContainerRequest = z.infer<typeof createContainerRequestSchema>;

export const updateContainerRequestSchema = z
    .object({
        title: z.string().max(1000).optional(),
        icon: z.string().max(120).nullable().optional(),
        color: labelColorSchema.nullable().optional(),
        config: z.record(z.string(), z.unknown()).nullable().optional(),
        /**
         * The source's dates again — an edit upstream moves `sourceUpdatedAt`, and a mirror that
         * learns a date it did not have on the first pass writes it here. See
         * {@link createContainerRequestSchema}. Absent means "leave as it was"; null clears it.
         */
        sourceCreatedAt: z.iso.datetime().nullable().optional(),
        sourceUpdatedAt: z.iso.datetime().nullable().optional()
    })
    .refine((value) => Object.keys(value).length > 0, { message: "Nothing to update" });

export type UpdateContainerRequest = z.infer<typeof updateContainerRequestSchema>;

/**
 * Moving is separate from updating because it is the one mutation with a structural precondition:
 * a container may not become its own descendant, and the check has to happen inside the same
 * transaction as the write.
 */
export const moveContainerRequestSchema = z.object({
    parentId: idSchema.nullable(),
    /** Index among the new parent's children. Omitted means "append". */
    index: z.number().int().min(0).optional()
});

export type MoveContainerRequest = z.infer<typeof moveContainerRequestSchema>;

/**
 * Duplicating a container — the sidebar's copy-and-paste. Shallow by design: the copy has the
 * original's content and none of its children, so a copied page embeds the same containers the
 * original does rather than a second set of them nobody asked for.
 */
export const copyContainerRequestSchema = z.object({
    parentId: idSchema,
    /** Index among the new parent's children. Omitted means "append". */
    index: z.number().int().min(0).optional()
});

export type CopyContainerRequest = z.infer<typeof copyContainerRequestSchema>;

/**
 * How a level of children may be ordered (ADR-less: a listing control, not a new concept).
 *
 * `tree` is the order the tree itself is in — the fractional index somebody dragged the rows into —
 * and is the default because it is the only one a person *authored*. The other three are questions
 * asked of a folder rather than statements about it: what is it called, when did it last change,
 * when did it appear.
 *
 * Deliberately a closed set rather than a column name. A client naming a column is a client choosing
 * an index, and the two timestamps are the only ones a listing has any business ordering by.
 *
 * **`updated` and `created` are the shown dates** ({@link shownUpdatedAt}), not the row's own: a
 * folder of mirrored messages sorted by "when it last changed" is sorted by when each message was
 * said, because the afternoon they were all written here is the same afternoon for all of them and
 * orders nothing (ADR 0184).
 */
export const childrenSorts = ["tree", "title", "updated", "created"] as const;
export type ChildrenSort = (typeof childrenSorts)[number];

export const sortDirections = ["asc", "desc"] as const;
export type SortDirection = (typeof sortDirections)[number];

export const childrenQuerySchema = z.object({
    /** Sidebar paging: children after this id, in tree order. */
    after: idSchema.optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200),
    includeDeleted: queryBoolean.default(false),
    /**
     * Narrows the listing to children whose **displayed** title contains this, case-insensitively.
     *
     * Server-side because a listing is paged, and a filter applied to the page in hand would search
     * whatever happened to have been scrolled past — silently, and differently depending on how far
     * somebody had got. The one place that knows the whole level is the one that pages it.
     *
     * "Displayed" rather than "stored" is the part with teeth: a `link` holds no title of its own and
     * takes the one it shows from its target, so a wiki category — which is a folder of links
     * and nothing else — would match nothing at all on a naive column filter.
     *
     * Ordering is unchanged. This is a filter on a listing, not a relevance ranking; the index is
     * where "best match" lives, and a folder in tree order that suddenly reordered itself as you
     * typed would be a different component wearing this one's clothes.
     */
    query: z.string().trim().min(1).max(200).optional(),
    /**
     * Which order to page the level in, and which way round. See {@link childrenSorts}.
     *
     * Keyset paging follows: the cursor is still the id of the last row of the previous page, and the
     * comparison is on `(the sorted value, id)` rather than on `(sortKey, id)`. That keeps the one
     * property the cursor exists for — a page boundary that survives somebody else inserting a
     * sibling — for every order rather than only for the default.
     *
     * A caller that leaves both off gets exactly the bytes it got before this existed, which is what
     * keeps the desktop copy's fallback cache keys unchanged for the default listing (ADR 0135).
     */
    sort: z.enum(childrenSorts).default("tree"),
    dir: z.enum(sortDirections).default("asc"),
    /**
     * Only children of this type.
     *
     * For a caller that wants a handful of rows out of a long level — the drafts in a chat room, whose
     * other children are its whole mirrored transcript. Without it the only way to find three drafts
     * among two thousand messages was to page through all two thousand, which is what opening a room
     * used to cost. A server older than this ignores it and answers the whole level, so a caller keeps
     * its own filter as well.
     */
    type: z.string().min(1).max(120).optional()
});

export const containerPageSchema = z.object({
    items: z.array(containerSchema),
    /** Present when more children exist; pass it back as `after`. */
    nextCursor: idSchema.nullable()
});

export type ContainerPage = z.infer<typeof containerPageSchema>;

// --- embeds ------------------------------------------------------------------------------------------

export const embedCheckQuerySchema = z.object({
    /** The container that would be embedded. */
    target: idSchema
});

export const embedCheckSchema = z.object({
    /**
     * False when embedding the target would close a loop — the target already renders the container
     * asking, directly or through a chain of embeds. A **link** is always allowed, because a link is
     * drawn as a badge and never mounts what it points at.
     */
    allowed: z.boolean()
});

export type EmbedCheck = z.infer<typeof embedCheckSchema>;

// --- access control ---------------------------------------------------------------------------------

export const subjectTypes = ["user", "group"] as const;
export type SubjectType = (typeof subjectTypes)[number];

export const aclGrantSchema = z.object({
    id: idSchema,
    containerId: idSchema,
    subjectType: z.enum(subjectTypes),
    subjectId: idSchema,
    level: z.enum(permissionLevels),
    createdAt: z.iso.datetime()
});

export type AclGrant = z.infer<typeof aclGrantSchema>;

export const containerAclSchema = z.object({
    /** Grants attached to this container itself. */
    grants: z.array(aclGrantSchema),
    /** Grants that apply through an ancestor, for display. Never editable here — they belong there. */
    inherited: z.array(aclGrantSchema)
});

export type ContainerAcl = z.infer<typeof containerAclSchema>;

/**
 * Grants that may be **written**. Reading them back uses {@link aclGrantSchema}, which still knows
 * about groups and about every level, because rows written before these narrowings may exist and the
 * dialog has to show them.
 *
 * `user` only, on purpose. `subject_type` has had a `group` member since the first migration and no
 * resolver has ever looked at one: `resolve`, `resolveRoots`, `resolveChildren` and `filterReadable`
 * all filter on `subject_type = 'user'`. A group grant was therefore accepted, stored, listed back in
 * the sharing dialog — and enforced nowhere, so the dialog could show an arrangement that was not in
 * effect. It failed closed, which is the right direction, but it left two things disagreeing about
 * who has access and made "implement groups" a change that would silently switch on every grant
 * written in the meantime. Until a resolver knows what a group is, this refuses to record one.
 *
 * **`level` says the same thing the service does.** This accepted every member of `permissionLevels`
 * and left the narrowing to `SharingService.replaceGrants`, which has always answered 400 for a level
 * a share may not carry. Nothing was reachable that should not have been — the point is that the
 * schema is the wire contract and the source of the OpenAPI, so advertising four levels where two are
 * taken made this document disagree with the system it describes. The refusal is at the edge now, in
 * the same place and shape as `subjectType`'s.
 *
 * The two it excludes are excluded for different reasons, both in {@link shareableLevels}: `comment`
 * means nothing while no part of the product reads or writes a comment, and `admin` is the rung the
 * platform computes for an **owner** (`acl.ts`, `row.owns ? "admin" : undefined`), so a grant naming
 * it would confer what ownership does — the one thing ADR 0112 settled a share may never do.
 */
export const setAclRequestSchema = z.object({
    /** The complete list, which is what a save is: whoever is not in it stops reaching the container. */
    grants: z.array(
        z.object({
            subjectType: z.literal("user"),
            subjectId: idSchema,
            level: z.enum(shareableLevels)
        })
    )
});

export type SetAclRequest = z.infer<typeof setAclRequestSchema>;

/**
 * The two types whose **content is not their own**: they name a range of the document above them.
 *
 * `DocumentProjection` makes a `document.section` when a heading is typed and a `document.code` when
 * a fence is, and neither has a CRDT, a `content` or anything else to read — the text is in the
 * document's, and every reader of a section opens *that* and slices it (`SectionView`, `CodeView`).
 *
 * Which is why they are named here rather than left to be discovered: **a grant on one of them
 * cannot be honoured.** The platform would let the reader through and the view would then find a
 * document it may not open, which is a share that appears to work and shows nothing. So the sharing
 * dialog does not offer it and {@link SharingService.share} refuses it — share the document, and the
 * sections in it follow, which is what the person meant.
 *
 * It is a list of two names rather than a manifest flag because it is not a property a plugin can
 * have: these two types are the platform's own projection of its own document format, and the shell
 * already names them for the same reason (`components/plugin/core-views.ts`).
 */
export const projectedContainerTypes = ["document.section", "document.code"] as const;

/** Whether this type's content is a slice of the document above it. See {@link projectedContainerTypes}. */
export function isProjectedType(type: string | undefined): boolean {
    return (projectedContainerTypes as readonly string[]).includes(type ?? "");
}

/**
 * One person's access to one container, as the sharing dialog lists it.
 *
 * `via` is what makes an inherited grant legible: a container three levels inside a shared folder is
 * shared, and the row that says so has to be able to point at the folder that did it — otherwise the
 * only honest thing the dialog can say about the grant it cannot remove is nothing.
 */
export const shareEntrySchema = z.object({
    user: userSummarySchema,
    level: z.enum(permissionLevels),
    /** The container the grant is attached to. Equal to the container asked about, or an ancestor. */
    containerId: idSchema,
    /** That ancestor's title, when it is one. Null for a grant on the container itself. */
    via: z.string().nullable()
});

export type ShareEntry = z.infer<typeof shareEntrySchema>;

/**
 * Everything the sharing dialog needs about one container, in one answer.
 *
 * It is a *view*, not the ACL: {@link containerAclSchema} is the grant rows, which only an owner may
 * read, and this is what anybody who can see the container may be told about who else can — the
 * owner, the people it reaches, and whether this account is allowed to change any of it.
 */
export const containerSharingSchema = z.object({
    containerId: idSchema,
    owner: userSummarySchema,
    /** True when this account owns the container and may therefore change the grants below. */
    mayManage: z.boolean(),
    /** Grants on the container itself, which an owner may edit. */
    direct: z.array(shareEntrySchema),
    /** Grants reaching it through an ancestor. Never editable here — they belong to that ancestor. */
    inherited: z.array(shareEntrySchema)
});

export type ContainerSharing = z.infer<typeof containerSharingSchema>;

/**
 * What this account has shared and what has been shared with it — the sidebar's Shared section and
 * the badges in the tree, in one call.
 *
 * Ids rather than containers on the `byMe` side: those rows are already in the tree the sidebar is
 * drawing, and a second copy of them would be a second thing to keep up to date. The `withMe` side
 * carries whole containers because they are somewhere the sidebar has never listed — that is what
 * being shared *with* you means — and the account has nowhere else to get them from.
 */
export const shareOverviewSchema = z.object({
    /** Containers this account owns that carry a grant of their own. */
    byMe: z.array(idSchema),
    /**
     * The topmost container of each thing somebody else shared. A grant on a folder *and* on a page
     * inside it is one entry, the folder — the page is reachable through it, and listing both would
     * put the same thing in the sidebar twice.
     */
    withMe: z.array(containerSchema),
    /** Everyone named above — the owners of `withMe` — so the sidebar can group without a second call. */
    users: z.array(userSummarySchema)
});

export type ShareOverview = z.infer<typeof shareOverviewSchema>;

// --- references (embeds) -----------------------------------------------------------------------------

export const containerReferenceSchema = z.object({
    sourceContainerId: idSchema,
    targetContainerId: idSchema,
    mode: z.literal("embed"),
    /** Opaque to the platform; the source plugin decides what it means. */
    placement: z.string().nullable()
});

export type ContainerReference = z.infer<typeof containerReferenceSchema>;

// --- content, written server-side (ADR 0010) ---------------------------------------------------------

/**
 * A write into a container's `content` CRDT document, performed by the **server** as a full peer.
 *
 * This exists because a plugin service has no other way to put anything in a container: it holds no
 * CRDT documents, and the WebSocket gateway refuses binary frames from a service on purpose. It is
 * markdown and only markdown, so it applies to types whose CRDT layout is `document@1` — a mail
 * message body, a mirrored wiki page — and is refused for anything else rather than corrupting it.
 *
 * The same route serves a user with `edit`, because "replace this document's text" is a perfectly
 * ordinary thing to want and there is no reason for two implementations of it.
 */
export const writeContentRequestSchema = z.object({
    text: z.string().max(4_000_000),
    /** `replace` discards what is there; `append` adds after a blank line. */
    mode: z.enum(["replace", "append"]).default("replace")
});

export type WriteContentRequest = z.infer<typeof writeContentRequestSchema>;

export const writeContentResponseSchema = z.object({
    /** Characters written. Zero means the document already said exactly this. */
    written: z.number().int().nonnegative()
});

export type WriteContentResponse = z.infer<typeof writeContentResponseSchema>;

/**
 * The markdown *source* of a container, read back from the server's own copy of the document.
 *
 * The counterpart of the write above, and not the same thing as `/text`: that one is the plain-text
 * projection, with the syntax taken out for search and for the agent. This is what was written, marks
 * and all, which is what a renderer needs.
 *
 * It exists for readers of documents nobody is editing — a mirrored chat transcript, above all. Those
 * could open every message as a live CRDT document over the socket, and a room with fifty messages in
 * it would then hold fifty subscriptions to text that changes when somebody else's server says so and
 * never otherwise. One cheap read each is the honest shape for a mirror.
 */
export const readContentResponseSchema = z.object({
    text: z.string()
});

export type ReadContentResponse = z.infer<typeof readContentResponseSchema>;

/**
 * A container's **text projection** — `GET /api/containers/:id/text`, ADR 0036's one door.
 *
 * Distinct from `/content` above in what it is *for*: that is the markdown a renderer needs, this is
 * the prose a reader needs, and for most container types there is no markdown at all. A calendar
 * event, a table and a drawing all have text and none of them have a document, which is why this is
 * answered by the owning plugin's service and `/content` is not.
 *
 * `source` is here because "no text" and "a title" are different answers and a caller that cannot
 * tell them apart will read the second as the first. It is what lets the agent say *"this is a table;
 * its plugin publishes no text projection"* rather than reporting an empty container.
 */
export const containerTextSchema = z.object({
    text: z.string(),
    /**
     * `unknown` is not about the container: it means the *server* could not resolve its type — a
     * plugin that is not installed, or disabled. It reads as a title and must not be treated as one,
     * because "no answer" and "no text" lead to different decisions.
     */
    source: z.enum(["document", "file", "chat", "workflow", "children", "plugin", "title", "unknown"]),
    /** True when the projection hit its character budget. What was cut is gone, not paged. */
    truncated: z.boolean()
});

export type ContainerText = z.infer<typeof containerTextSchema>;

/** Asked by a plugin service composing a projection from another container's (ADR 0036). */
export const containerTextQuerySchema = z.object({
    /**
     * The walk this read belongs to, handed to the service in the `container.toText` payload.
     *
     * A service composing an answer spends from the depth and the character budget of the projection
     * it is part of, and **the platform holds both** — the ticket is how a call says which walk it
     * belongs to without being trusted to say what is left of it. Absent for an ordinary read.
     */
    ticket: z.string().min(1).max(200).optional()
});

/**
 * A container's CRDT snapshot, for **the service that owns its type** and nobody else.
 *
 * A plugin's service could write content since ADR 0010 and could not read it back, which is the
 * reason `toText` was impossible for every type with a layout of its own: a table's service needs the
 * `table@1` snapshot to render cells into a sentence. Base64 rather than a binary body so that the
 * one thing a service has to get right is `atob`, not content negotiation.
 */
export const containerCrdtSchema = z.object({
    /** The Loro snapshot, base64. Empty when the container has no document of that kind yet. */
    snapshot: z.string(),
    /** The layout it is in, from the type's manifest — `table@1`. Absent for a type with no CRDT. */
    schema: z.string().nullable()
});

export type ContainerCrdt = z.infer<typeof containerCrdtSchema>;

export const containerCrdtQuerySchema = z.object({
    /** Which document: a type's own content, or the tree layout. Defaults to `content`. */
    kind: z.enum(["content", "tree"]).default("content")
});

/**
 * The other direction: a Loro **update** a plugin's service produced, for the platform to apply.
 *
 * The read above has existed since ADR 0036 and the write did not, which meant a layout the platform
 * does not own could be read by anything and written by **a browser only**. A `table@1` is the case
 * that showed what that costs: `table.fromCells` is registered in a page, so the assistant —
 * which has no page — could create a table of the right size and never put a number in it. Measured
 * on 2026-08-24: it made the grid, called the capability, was refused, tried `edit_container`, was
 * refused, and printed the table it could not write into its answer.
 *
 * An **update**, not a snapshot. A snapshot is the whole document as one peer believes it to be, and
 * applying one as though it were a change is how a concurrent edit gets overwritten by a service that
 * read the document a second earlier. An update carries only what the writer did, so it merges with
 * whatever else happened — which is the entire reason the content is a CRDT (ADR 0001).
 *
 * Base64, for the reason the read gives: the one thing a service has to get right is `btoa`.
 */
export const writeContainerCrdtRequestSchema = z.object({
    /**
     * Only ever the content document. A container's place in the tree is an access-control
     * decision (ADR 0112), and the routes that make one — create, move, delete — are the way to
     * change it.
     */
    kind: z.literal("content").default("content"),
    /** A Loro update, base64. `export({ mode: "update", from })` on the service's own document. */
    update: z.string().min(1).max(8_000_000)
});

export type WriteContainerCrdtRequest = z.infer<typeof writeContainerCrdtRequestSchema>;

export const writeContainerCrdtResponseSchema = z.object({
    /** Bytes applied. Zero means the update said nothing this document did not already know. */
    applied: z.number().int().nonnegative()
});

export type WriteContainerCrdtResponse = z.infer<typeof writeContainerCrdtResponseSchema>;

/** How many bodies one request may ask for. A page of a transcript is forty; this is room to spare. */
export const CONTENTS_LIMIT = 100;

/**
 * The same read, for many containers at once.
 *
 * A transcript is the reason. Drawing a page of a chat room means having the text of forty messages,
 * and asking for them one at a time is forty requests, forty round trips and forty authentications to
 * put one screen up — which is what "the chat is slow" turned out to mean. The bodies are known
 * together, they are wanted together, and this asks for them together.
 */
export const contentsQuerySchema = z.object({
    /** Comma-separated container ids, at most {@link CONTENTS_LIMIT} of them. */
    ids: z.string().min(1)
});

/**
 * The bodies, in no promised order — read them by id.
 *
 * A container the caller may not read is **absent** rather than empty, exactly as it is absent from a
 * listing of children: the answer must not disclose that an id exists.
 */
export const readContentsResponseSchema = z.object({
    items: z.array(z.object({ id: idSchema, text: z.string() }))
});

export type ReadContentsResponse = z.infer<typeof readContentsResponseSchema>;

/**
 * The same **containers**, for many at once.
 *
 * The counterpart of {@link contentsQuerySchema}, added for the same reason and by the same argument
 * (ADR 0059): a search result list draws twenty rows, and a plugin that draws its own rows — a chat
 * message as a face and a time, a mail as a sender and a date — needs each hit's container to do it.
 * One request per row is twenty round trips and twenty permission checks to put one list up, which is
 * exactly what the batched body read was introduced to stop.
 *
 * The limit is the same number: what a caller may ask for should not depend on which of the two it is
 * asking about.
 */
export const containersQuerySchema = z.object({
    /** Comma-separated container ids, at most {@link CONTENTS_LIMIT} of them. */
    ids: z.string().min(1)
});

/**
 * The containers, in no promised order — read them by id.
 *
 * A container the caller may not read is **absent** rather than refused, exactly as it is absent from
 * a listing of children: the answer must not disclose that an id exists.
 */
export const readContainersResponseSchema = z.object({
    items: z.array(containerSchema)
});

export type ReadContainersResponse = z.infer<typeof readContainersResponseSchema>;

/*
 * ---------------------------------------------------------------------------------------------------
 * The batched reads a copy is made of (ADR 0132).
 *
 * The three above exist because a *screen* needs many containers at once. These exist because a
 * **copy** does, and the arithmetic is the whole argument: the desktop walk asked four requests per
 * container — a listing, the text projection, the blob listing and a snapshot — so an instance with
 * 58,595 containers cost roughly 235,000 requests for one pass of "Everything". At the default read
 * budget that is nine minutes of sustained four-hundred-a-second against an instance somebody else is
 * trying to use. Batched by a hundred it is a little over two thousand.
 *
 * **What this saves is round trips, not database work.** The server does the same per-container work
 * inside the loop and makes the same per-container permission check; what goes away is the request,
 * the authentication, the rate-limit token and the round trip around each one — which over a tunnel
 * or a VPN, which is how a desktop app usually reaches its instance, is nearly all of the elapsed
 * time. Nothing here is a way to read faster than the ACL allows.
 *
 * The same limit and the same rule as the reads above: an id the caller may not read is **absent**
 * from the answer rather than refused, because the answer must not disclose that an id exists.
 * ---------------------------------------------------------------------------------------------------
 */

/** The `?ids=` form the batched reads below share. */
export const containerIdsQuerySchema = z.object({
    /** Comma-separated container ids, at most {@link CONTENTS_LIMIT} of them. */
    ids: z.string().min(1)
});

/**
 * The text projection, for many containers at once.
 *
 * The one batched read whose per-item cost is not the platform's: a type whose layout the platform
 * does not own answers this from its plugin's service (ADR 0036), so this is a hundred service calls
 * in one request rather than a hundred requests each making one. The service calls are still a
 * hundred — batching the wire does not batch them — but they no longer each carry a round trip from
 * the machine making the copy.
 */
export const readContainerTextsResponseSchema = z.object({
    items: z.array(containerTextSchema.extend({ id: idSchema }))
});

export type ReadContainerTextsResponse = z.infer<typeof readContainerTextsResponseSchema>;

/**
 * Which blobs each of many containers references.
 *
 * Almost always the empty list, which is exactly why asking one container at a time was waste: the
 * walk spent a request per container to be told "none" for all but a few hundred of them.
 */
export const readContainerBlobListsResponseSchema = z.object({
    items: z.array(z.object({ id: idSchema, blobs: z.array(blobSchema) }))
});

export type ReadContainerBlobListsResponse = z.infer<typeof readContainerBlobListsResponseSchema>;

/**
 * A page of children for many parents at once.
 *
 * `parents` rather than `ids`, because the ids name the containers whose children are wanted rather
 * than the containers being answered — and the walk's own pages are the shape a sidebar asks with, so
 * `limit` is here and means per parent.
 *
 * Each parent gets its own `nextCursor`, and a parent with more children than fit is **paged
 * individually** afterwards by the caller. That is deliberate: a shared cursor across parents would
 * make the answer's size depend on which parents happened to be listed together, which is the
 * property this route exists to remove.
 */
export const childrenBatchQuerySchema = z.object({
    /** Comma-separated parent ids, at most {@link CONTENTS_LIMIT} of them. */
    parents: z.string().min(1),
    limit: z.coerce.number().int().min(1).max(500).default(200)
});

export const readChildrenBatchResponseSchema = z.object({
    items: z.array(containerPageSchema.extend({ id: idSchema }))
});

export type ReadChildrenBatchResponse = z.infer<typeof readChildrenBatchResponseSchema>;

/**
 * How many bytes of snapshot one batched CRDT read may answer with.
 *
 * The one batched read that can be *large*: a snapshot is the bulk of what a copy weighs, and a
 * hundred of them in one JSON body is how a batch route turns into the enormous response it was
 * supposed to prevent. So this route answers **as many as fit** and names the rest: most batches are
 * a hundred empty or tiny documents in a few kilobytes, and a folder full of long documents degrades
 * smoothly towards one-per-request rather than producing a 200 MB body.
 *
 * Eight megabytes because the desktop copy declines to store a response above sixty-four and the
 * shell holds the whole body in memory while it parses it; a budget well under both leaves the
 * failure mode as "ask again", which the caller is already written to do.
 */
export const CRDT_BATCH_BYTES = 8 * 1024 * 1024;

export const crdtBatchQuerySchema = containerIdsQuerySchema.extend({
    /** Which document: a type's own content, or the tree layout. Defaults to `content`. */
    kind: z.enum(["content", "tree"]).default("content")
});

export const readCrdtBatchResponseSchema = z.object({
    items: z.array(containerCrdtSchema.extend({ id: idSchema })),
    /**
     * The ids this answer stopped short of, in the order they were asked for.
     *
     * Empty in the ordinary case. Non-empty means the byte budget was reached, **not** that anything
     * was refused — ask again with exactly these. A caller that ignores this field copies part of a
     * workspace and believes it copied all of it, which is the failure this whole area exists to make
     * impossible to have silently.
     */
    remaining: z.array(idSchema)
});

export type ReadCrdtBatchResponse = z.infer<typeof readCrdtBatchResponseSchema>;

// --- secrets (ADR 0010) ------------------------------------------------------------------------------

/**
 * Credentials belonging to a configured container — a mailbox password, a chat server's personal
 * access token.
 *
 * A value written here is encrypted and **never returned to a browser**. The only reader is the
 * service of the plugin that owns the container's type; a user with `edit` may write one, replace one
 * and ask which names are set, which is everything an account dialog needs and nothing more.
 *
 * `null` deletes. Omitting a name leaves it alone — that is what makes "save the account without
 * retyping the password" work.
 */
export const setSecretsRequestSchema = z.object({
    secrets: z.record(z.string().min(1).max(120), z.string().max(8192).nullable())
});

export type SetSecretsRequest = z.infer<typeof setSecretsRequestSchema>;

/** What a *user* may learn about a container's secrets: their names, never their values. */
export const secretStatusSchema = z.object({
    names: z.array(z.string())
});

export type SecretStatus = z.infer<typeof secretStatusSchema>;

/** What a *service* reads. Values in the clear, over the same channel its token already travels on. */
export const secretValuesSchema = z.object({
    secrets: z.record(z.string(), z.string())
});

export type SecretValues = z.infer<typeof secretValuesSchema>;

// --- the trash ---------------------------------------------------------------------------------------

/**
 * One entry in the trash: a container somebody deleted, and everything that went with it.
 *
 * **One entry per delete, not per row.** Sending a folder of five hundred things to the trash is one
 * line here, because a list of five hundred lines is not a thing anybody can restore from. `contained`
 * is how many rows went with it, so the entry can say what restoring would bring back.
 *
 * The container itself is included whole rather than summarised: the panel draws the same icon, title
 * and type badge the sidebar draws, and every one of those is already a function of a `Container`.
 */
export const trashEntrySchema = z.object({
    container: containerSchema,
    /** How many containers beneath this one went to the trash with it. Zero for a leaf. */
    contained: z.number().int().min(0),
    /**
     * Where it was, as a path of ancestor titles from the root down to the parent — for the person
     * looking at a list of things they deleted and needing to tell two "Notes" apart.
     *
     * Ancestors that have themselves been purged are simply absent, so this is a hint and never a
     * route: restoring puts a container back where its own parent chain says, not where this says.
     */
    path: z.array(z.string()),
    deletedAt: z.iso.datetime(),
    /** When the sweep will delete it for good. */
    purgeAt: z.iso.datetime()
});

export type TrashEntry = z.infer<typeof trashEntrySchema>;

export const trashQuerySchema = z.object({
    after: idSchema.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50)
});

export const trashPageSchema = z.object({
    items: z.array(trashEntrySchema),
    nextCursor: idSchema.nullable(),
    /** The instance's retention window, so the panel can say "7 days" without a second call. */
    retentionDays: z.number().int().min(1)
});

export type TrashPage = z.infer<typeof trashPageSchema>;

/** What a purge or an empty did. Counted rather than listed: the ids are gone. */
export const purgeResultSchema = z.object({
    /** Containers deleted for good, including everything beneath the ones named. */
    purged: z.number().int().min(0)
});

export type PurgeResult = z.infer<typeof purgeResultSchema>;

/**
 * What a mirror drops when it is about to import a container's children again (ADR 0069).
 *
 * **The types, not the ids.** A mirror asking this has no list to give: the whole reason it is
 * re-importing is that what is stored is not what it wants stored, and enumerating eight thousand
 * children to name them back one at a time is the cost this exists to avoid. It names what it mirrors
 * instead, and the platform holds it to the types its plugin declared — the same rule that governs
 * `by-type`, so this reaches nothing a service could not already reach one id at a time.
 */
export const discardChildrenRequestSchema = z.object({
    /** Every child of this type goes, with its subtree. Must be the calling service's own types. */
    types: z.array(z.string().min(1).max(120)).min(1).max(20)
});

export type DiscardChildrenRequest = z.infer<typeof discardChildrenRequestSchema>;

/** What a discard did. Counted rather than listed, like a purge: the ids are gone. */
export const discardResultSchema = z.object({
    /** Containers destroyed, including everything beneath the children that matched. */
    discarded: z.number().int().min(0)
});

export type DiscardResult = z.infer<typeof discardResultSchema>;

// --- the change feed (ADR 0103) -----------------------------------------------------------------------

/**
 * One container that has changed since a watermark — **the whole row**, as this reader may see it.
 *
 * It used to be four fields, on the reasoning that a reader only needs to decide what to re-ask for
 * and "sending the row itself would make the feed as expensive as the listings it exists to avoid".
 * That was true of a reader that then went and asked. It was also the entire reason a *walk* existed:
 * the feed said which containers moved and the desktop copy had to fetch each one, four requests
 * apiece, ~235,000 of them for one pass over 58,595 containers.
 *
 * Carrying the row instead makes a *catch-up* free: a reader that has the row does not ask for
 * anything, so the listings the four fields were avoiding are avoided more completely rather than
 * less. It does **not** make `since=0` a first copy — that is a property of the scan, not of the
 * payload, and {@link changesQuerySchema} has the measurement.
 *
 * `permission` is this reader's, which is why the feed has always been per-user (`ChangeService.since`
 * takes a `userId` and walks the ACL to filter). Resolving the level costs the same walk that deciding
 * readability already cost.
 */
export const containerChangeSchema = z.object({
    /**
     * The container exactly as `GET /api/containers/:id` answers it for this reader.
     *
     * It subsumes the three fields this carried before — `id`, `parentId` and `deletedAt` are all on
     * the DTO — so a reader that only wants to know what to refresh still reads them here, and one
     * that wants the row no longer has to ask. A **trashed** container arrives as a row with
     * `deletedAt` set, which is what makes a deletion a change rather than a removal; a container that
     * has been purged has no row left and appears in `removed` instead.
     */
    container: containerSchema,
    /** Its place on the instance's clock. */
    rev: z.number().int()
});

export type ContainerChange = z.infer<typeof containerChangeSchema>;

/** One document that has changed: the container it belongs to, and which of its two documents. */
export const documentChangeSchema = z.object({
    containerId: idSchema,
    kind: z.enum(["content", "tree"])
});

export type DocumentChange = z.infer<typeof documentChangeSchema>;

export const changesQuerySchema = z.object({
    /**
     * The watermark from the last answer. `0` — the default — means "I have nothing", and **that is
     * still not what this route is for**, even now that it carries whole rows.
     *
     * The reason is not the payload, it is the scan: the feed takes the next `limit` revisions that
     * exist on the **instance** and then asks which of them this account may see. So a reader holding
     * nothing pages the whole clock rather than its own subtree — measured on the development
     * instance, 58,595 containers and a clock past 620,000, that is over a thousand pages of other
     * people's churn to reach three of your own, with a recursive ACL walk over 500 ids per page.
     *
     * A first copy is therefore still a walk scoped to what the reader can read (ADR 0103), and this
     * is what keeps it current afterwards. What carrying the row *did* change is that keeping current
     * no longer costs four requests per changed container — see {@link containerChangeSchema}.
     */
    since: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(1000).default(500)
});

/**
 * What has changed on this instance since a watermark, as far as this account may see it (ADR 0103,
 * ADR 0103).
 *
 * **Changes and removals both.** A row deleted outright is not there to carry a `rev`, so the first
 * version of this could not mention one and the reader compensated by walking the whole instance once
 * a day. `removed` is that missing half, read from the removals log written by the one transaction
 * that destroys containers — so a reader that keeps one number never has to enumerate what is left in
 * order to find out what is not.
 */
export const changesSchema = z.object({
    rows: z.array(containerChangeSchema),
    documents: z.array(documentChangeSchema),
    /**
     * Containers that no longer exist. Ids only — there is nothing left to describe — and **not
     * filtered by permission**, because there is no row left to check one against. A reader acts on
     * the ones it holds and ignores the rest; ADR 0103 §"What this discloses" is the reasoning.
     */
    removed: z.array(idSchema),
    /** Pass this back as `since`. It never moves past what this answer actually covers. */
    watermark: z.number().int(),
    /**
     * The clock as it stands, over **committed** rows only.
     *
     * What a reader stores after walking everything: measured before the walk, so anything that
     * happens during it is reported by the next feed rather than missed. It is the tables' own
     * maxima rather than the sequence's `last_value`, which counts numbers handed out to transactions
     * that may not have committed and can therefore be ahead of anything a reader could have seen.
     */
    now: z.number().int(),
    /**
     * False when the **limit** cut the answer short, and the reader should ask again straight away.
     *
     * Not set by the settle window: an answer that stops a minute short of the present is up to date
     * as far as anyone can be sure, and a reader that looped on that would spin until the window
     * passed. See `ChangeFeed` on why the watermark holds back at all.
     */
    complete: z.boolean()
});

export type Changes = z.infer<typeof changesSchema>;

// --- the first copy (ADR 0103) ------------------------------------------------------------------------

/**
 * **Everything this account can read, paged over its own containers rather than over the clock.**
 *
 * The half {@link changesQuerySchema} says it is not. The feed keeps a copy current and cannot start
 * one, because its scan is over the **instance** — it takes the next `limit` revisions that exist and
 * then asks which of them this reader may see. On the development instance, 58,595 containers and a
 * clock past 620,000, a reader holding nothing pages over a thousand times through other people's
 * churn to reach three of its own.
 *
 * This scans the other way round: the set is decided by the ACL first — the containers this account
 * owns or has been granted, and everything beneath them — and only then paged. So the number of pages
 * is a fact about the reader rather than about how busy the instance has been, and it is the same
 * `limit + 1` keyset every other listing here uses.
 *
 * The ordering is by **id**, and that is not laziness. Ids are uuid7, so the order is roughly
 * creation order, which puts a container's ancestors before it far more often than not — a copy
 * applying rows in this order mostly has the parent when the child arrives. Nothing depends on it:
 * the local model has no foreign key precisely so that a row may arrive before the row it points at
 * (`desktop/src/store/database.ts`). It is a cheaper listing, not an invariant.
 */
export const firstCopyQuerySchema = z.object({
    /** The id of the last row of the previous page. Keyset, as everywhere else here. */
    after: idSchema.optional(),
    limit: z.coerce.number().int().min(1).max(1000).default(500)
});

export const firstCopySchema = z.object({
    rows: z.array(containerSchema),
    /**
     * Which of these containers embed which others — **always empty** since ADR 0135
     * took away the only reader. Kept because installed desktop apps validate this response with a
     * schema that requires it.
     */
    references: z.array(containerReferenceSchema),
    /** Present when more remain; pass it back as `after`. */
    nextCursor: idSchema.nullable(),
    /**
     * **How many containers this reader can read**, in total, as of this page.
     *
     * The denominator, and the only one there is. A copy in progress otherwise has two numbers that
     * both count what has already happened — how many rows have arrived, and how many the pass has
     * heard of — and no way to say how much is left; a progress bar built on either reads `N of N`
     * from the first page onwards, because on a first copy they are the same number.
     *
     * Free to compute: `readableSet` is materialised in full on every page in order to slice one out
     * of it, so this is the length of a list already in hand.
     *
     * Optional because a client may be talking to a server older than this field, and absent has to
     * stay distinguishable from zero — a reader that treats a missing total as "none" draws a copy of
     * nothing.
     */
    total: z.number().int().nonnegative().optional(),
    /**
     * The clock as it stood when this page was answered, over committed rows only — the same value
     * {@link changesSchema.now} carries, and it is here on **every** page for one reason.
     *
     * A reader keeps the one from the **first** page and asks the feed from it once the copy is
     * complete. Taking it from the last page instead would skip everything that changed while the
     * copy was running; taking it from the first means those changes are simply delivered again,
     * which costs a re-application of rows that are already upserts. Later pages carry it so that a
     * reader which lost the first one can restart honestly rather than guess.
     */
    now: z.number().int()
});

export type FirstCopy = z.infer<typeof firstCopySchema>;
