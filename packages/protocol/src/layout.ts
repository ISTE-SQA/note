import { z } from "zod";
import { idSchema } from "./ids.js";
import { labelColorSchema } from "./containers.js";

/**
 * View groups and the pane layout inside them (Note.md §6.1, §6.3).
 *
 * A view group is one workspace: a tree of split panes, each holding tabs, each tab showing a
 * container. The rail lists them; the layout engine renders one at a time. Both live server-side per
 * user, because "layouts survive a reload" means surviving a reload on a different machine too.
 *
 * The pane tree is stored **flat** — every node names its parent — rather than nested. Two reasons,
 * and both are about this being a wire format:
 *
 * - A nested schema is recursive, and a recursive zod schema is exactly the thing the response
 *   serialiser and the OpenAPI generator handle worst.
 * - Every mutation the layout engine performs (move a tab, split a pane, drop an empty one) is a
 *   lookup and a rewrite of one or two nodes. On a nested tree each of those is a search.
 *
 * The invariants a tree has and a list does not — one root, no orphans, no cycles — are checked by
 * {@link validateLayout}, which the server runs before it stores anything and the client runs before
 * it sends.
 */

/** One tab. `id` is client-generated and only has to be unique within the view group. */
export const layoutTabSchema = z.object({
    id: z.string().min(1).max(64),
    /**
     * The container this tab shows, or `null` for the **start tab** — the one a browser would call a
     * new tab. It is a real tab rather than a special empty state so that it can be reordered, moved
     * between panes, closed and restored like every other tab, and so that the shell has somewhere to
     * put a conversation that has not been started yet: the start page's agent box writes into a chat
     * whose container is only created by the first message (§8.1).
     *
     * Nullable rather than absent so a stored layout from before start tabs existed still parses.
     */
    containerId: idSchema.nullable().default(null),
    /**
     * What a **container-less** tab is showing: the new-tab page, or a view a plugin provides.
     *
     * `start` is the shell's own new-tab page. Anything else names a **plugin view** (ADR 0052) as
     * `"<pluginId>:<viewId>"` — a surface a plugin draws that is not a container, because there is no
     * container yet. The agent is the case that needed it: a conversation that has not been started
     * has nothing to name, since the first message is what creates it.
     *
     * It stays on the tab once the container exists, where it means "this is that plugin's tab": it is
     * how *new chat* knows which tab to empty and how the agent's button finds its way back to a
     * conversation already on screen. A tab that merely happens to show a chat container — a fork, one
     * opened from the sidebar — is not that, and does not carry it.
     *
     * A bare `chat` is what stored layouts written before this said, and still means the agent's.
     */
    kind: z.string().min(1).max(120).default("start"),
    /**
     * A preview tab (VS Code's italic tab) is the one a single click opens: the next preview replaces
     * it instead of accumulating beside it. Editing, double-clicking or dragging it makes it permanent.
     */
    preview: z.boolean().default(false)
});

export const layoutNodeSchema = z.object({
    id: z.string().min(1).max(64),
    /** Null for the root node. Every other parent must exist in the same list. */
    parentId: z.string().min(1).max(64).nullable().default(null),
    /**
     * `null` makes this a leaf — a pane holding tabs. Otherwise it is a split, and its children are
     * laid out along this axis in list order: `row` side by side, `column` stacked.
     */
    direction: z.enum(["row", "column"]).nullable().default(null),
    /** Share of the parent's axis, relative to its siblings. Written by the resize handles. */
    size: z.number().positive().max(1000).default(1),
    tabs: z.array(layoutTabSchema).max(64).default([]),
    /** Which tab this pane shows. Null for an empty pane and for every split. */
    activeTabId: z.string().min(1).max(64).nullable().default(null)
});

export const layoutSchema = z.object({
    /** Depth-first order is not required; {@link validateLayout} only cares that the links resolve. */
    nodes: z.array(layoutNodeSchema).min(1).max(64),
    /** The pane keyboard focus and "open here" go to. Null falls back to the first leaf. */
    activeNodeId: z.string().min(1).max(64).nullable().default(null)
});

export type LayoutTab = z.infer<typeof layoutTabSchema>;
export type LayoutNode = z.infer<typeof layoutNodeSchema>;
export type Layout = z.infer<typeof layoutSchema>;

/**
 * Checks what the shape of the schema cannot: that the flat list really is a tree. Returns the reason
 * it is not, or `undefined` if it is.
 *
 * Shared rather than server-only on purpose. The client can be sure a layout it is about to send will
 * be accepted, and a bug in the layout engine surfaces where it happened instead of as a 400 half a
 * second later.
 */
export function validateLayout(layout: Layout): string | undefined {
    const byId = new Map<string, LayoutNode>();
    for (const node of layout.nodes) {
        if (byId.has(node.id)) {
            return `duplicate node id ${node.id}`;
        }
        byId.set(node.id, node);
    }

    const roots = layout.nodes.filter((node) => node.parentId === null);
    if (roots.length !== 1) {
        return `a layout needs exactly one root, found ${roots.length}`;
    }

    const tabIds = new Set<string>();
    for (const node of layout.nodes) {
        if (node.parentId !== null && !byId.has(node.parentId)) {
            return `node ${node.id} names a parent that is not in the layout`;
        }
        if (node.direction !== null && node.tabs.length > 0) {
            return `node ${node.id} is a split and cannot hold tabs`;
        }
        for (const tab of node.tabs) {
            if (tabIds.has(tab.id)) {
                return `duplicate tab id ${tab.id}`;
            }
            tabIds.add(tab.id);
        }
        if (node.activeTabId !== null && !node.tabs.some((tab) => tab.id === node.activeTabId)) {
            return `node ${node.id} points at a tab it does not hold`;
        }

        // Walk to the root. Bounded by the node count, so a cycle terminates rather than hanging the
        // request that is validating it.
        let steps = 0;
        let current: LayoutNode | undefined = node;
        while (current?.parentId) {
            if ((steps += 1) > layout.nodes.length) {
                return `node ${node.id} is part of a cycle`;
            }
            current = byId.get(current.parentId);
        }
    }

    if (layout.activeNodeId !== null && !byId.has(layout.activeNodeId)) {
        return "the active node is not in the layout";
    }
    return undefined;
}

/** The layout a brand new view group starts with: one pane, no tabs. */
export function emptyLayout(paneId = "pane-1"): Layout {
    return {
        nodes: [{ id: paneId, parentId: null, direction: null, size: 1, tabs: [], activeTabId: null }],
        activeNodeId: paneId
    };
}

export const viewGroupSchema = z.object({
    id: idSchema,
    name: z.string().max(120),
    /** A lucide icon name, resolved by the shell exactly as a container's icon is. */
    icon: z.string().max(64).nullable(),
    /** Palette name, or null. Private to this user, like everything else on a view group. */
    color: labelColorSchema.nullable(),
    /** Pinned groups are the saved layouts of §6.1: they survive being closed. */
    pinned: z.boolean(),
    /** Whether the rail currently lists it as open. A pinned group that is closed still exists. */
    open: z.boolean(),
    /** Fractional index, ordering the rail. Same scheme as container siblings. */
    sortKey: z.string(),
    /**
     * The folder this group is filed under in the rail, or null for one that stands on its own.
     *
     * The folder **is** the name: there is no folder row anywhere, and two groups are in the same
     * folder exactly when this string matches. A folder with one group left in it is a folder with one
     * group in it, and the last group leaving takes the folder with it — which is the behaviour people
     * already expect from this idiom, and it costs no table, no id and no way for a folder to exist
     * with nothing inside it.
     */
    folder: z.string().max(60).nullable(),
    layout: layoutSchema,
    lastActiveAt: z.iso.datetime(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime()
});

export const viewGroupCreateRequestSchema = z.object({
    name: z.string().max(120).optional(),
    icon: z.string().max(64).nullable().optional(),
    pinned: z.boolean().optional(),
    folder: z.string().max(60).nullable().optional(),
    layout: layoutSchema.optional(),
    /** Places the new group after this one in the rail. Appended when absent. */
    afterId: idSchema.optional()
});

export const viewGroupUpdateRequestSchema = z
    .object({
        name: z.string().max(120).optional(),
        icon: z.string().max(64).nullable().optional(),
        color: labelColorSchema.nullable().optional(),
        pinned: z.boolean().optional(),
        open: z.boolean().optional(),
        /** Filing it under a folder, or taking it out of one with `null`. */
        folder: z.string().max(60).nullable().optional(),
        layout: layoutSchema.optional(),
        /** Stamps `lastActiveAt`, which is how a reload knows which group to restore. */
        active: z.literal(true).optional()
    })
    .refine((value) => Object.keys(value).length > 0, { message: "Nothing to update" });

export const viewGroupReorderRequestSchema = z.object({
    /** Moves the group after this one, or to the front when null. */
    afterId: idSchema.nullable()
});

export type ViewGroup = z.infer<typeof viewGroupSchema>;
export type ViewGroupCreateRequest = z.infer<typeof viewGroupCreateRequestSchema>;
export type ViewGroupUpdateRequest = z.infer<typeof viewGroupUpdateRequestSchema>;
export type ViewGroupReorderRequest = z.infer<typeof viewGroupReorderRequestSchema>;
