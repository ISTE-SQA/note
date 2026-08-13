import { z } from "zod";
import { idSchema } from "./ids.js";

/**
 * Containers are the only content unit in Note (Note.md §3.1). A document, a mail message, a
 * directory and a diagram differ in their `type` and in which plugin manages them — not in kind.
 */

/** Ordered from weakest to strongest; the index in this array *is* the comparison. */
export const permissionLevels = ["view", "comment", "edit", "admin"] as const;
export type PermissionLevel = (typeof permissionLevels)[number];

export function permissionAtLeast(actual: PermissionLevel | undefined, required: PermissionLevel): boolean {
    if (!actual) {
        return false;
    }
    return permissionLevels.indexOf(actual) >= permissionLevels.indexOf(required);
}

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
 * The drag-and-drop flavour carrying a container id, used by the sidebar when a row is dragged and by
 * any plugin that accepts a drop — a document turning one into an embed, for instance.
 *
 * It lives in the protocol rather than in the shell because both ends of a drag can be plugin code,
 * and a shared constant is the only thing that makes them agree.
 */
export const CONTAINER_DRAG_TYPE = "application/x-note-container";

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
    deletedAt: z.iso.datetime().nullable()
});

export type Container = z.infer<typeof containerSchema>;

export const createContainerRequestSchema = z.object({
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
    linkTo: idSchema.nullable().default(null)
});

export type CreateContainerRequest = z.infer<typeof createContainerRequestSchema>;

export const updateContainerRequestSchema = z
    .object({
        title: z.string().max(1000).optional(),
        icon: z.string().max(120).nullable().optional(),
        config: z.record(z.string(), z.unknown()).nullable().optional()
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
 * `z.coerce.boolean()` is a trap for query strings: it applies JavaScript truthiness, so the string
 * "false" coerces to `true`. Query flags are therefore parsed explicitly.
 */
const queryBoolean = z
    .union([z.boolean(), z.enum(["true", "false", "1", "0", ""])])
    .transform((value) => value === true || value === "true" || value === "1");

export const childrenQuerySchema = z.object({
    /** Sidebar paging: children after this id, in tree order. */
    after: idSchema.optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200),
    includeDeleted: queryBoolean.default(false)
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
    /**
     * False breaks inheritance: the container's own grants become the complete set. The owner always
     * keeps admin regardless, so a break cannot orphan a container.
     */
    inherit: z.boolean(),
    /** Grants that currently apply through an ancestor, for display. Empty when `inherit` is false. */
    inherited: z.array(aclGrantSchema)
});

export type ContainerAcl = z.infer<typeof containerAclSchema>;

export const setAclRequestSchema = z.object({
    inherit: z.boolean().optional(),
    grants: z
        .array(
            z.object({
                subjectType: z.enum(subjectTypes),
                subjectId: idSchema,
                level: z.enum(permissionLevels)
            })
        )
        .optional()
});

export type SetAclRequest = z.infer<typeof setAclRequestSchema>;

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
 * A write into a container's `content` CRDT document, performed by the **server** as a full peer (D2).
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
