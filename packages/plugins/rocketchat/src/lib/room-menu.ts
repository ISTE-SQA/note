import { containerUrl } from "@note/editor-document";
import { permissionAtLeast, type Container, type PermissionLevel } from "@note/protocol";
import type { ContainerContext } from "@note/plugin-api";
import { manifest } from "../../manifest.js";

/**
 * What the right-click menu on a room in the rail can do.
 *
 * **The room's own actions are the manifest's**, read from the declaration rather than listed again:
 * the sidebar's menu on the same room draws them from that declaration (ADR 0023), so the two menus
 * cannot drift — an action added to `rocketchat-channel` turns up in both, with the same label, icon,
 * confirmation and permission.
 *
 * Everything here is a person pressing an item. Nothing is new that the agent could reach (CLAUDE.md
 * §4.5): "Mark as read" is the call the conversation already makes when a room is opened.
 */

export interface RoomAction {
    id: string;
    name: string;
    icon: string;
    description: string | undefined;
    confirm: string | undefined;
    permission: PermissionLevel;
}

/** The `rocketchat-channel` actions, with the schema's defaults applied as the platform applies them. */
export const roomActions: readonly RoomAction[] = (
    manifest.containerTypes.find((entry) => entry.type === "rocketchat-channel")?.actions ?? []
).map(
    (action: {
        id: string;
        name: string;
        icon?: string;
        description?: string;
        confirm?: string;
        permission?: PermissionLevel;
    }) => ({
        id: action.id,
        name: action.name,
        icon: action.icon ?? "play",
        description: action.description,
        confirm: action.confirm,
        permission: action.permission ?? "edit"
    })
);

/** Whether this reader may run it on this room: the room's own permission, else the view's. */
export function mayRun(ctx: ContainerContext, room: Container, action: { permission: PermissionLevel }): boolean {
    return permissionAtLeast(room.permission ?? ctx.permission.value, action.permission);
}

/**
 * Runs one of the room's actions the way the sidebar does: ask when it says to, hand it to the
 * service, and say what began — the work itself outlives the call (a whole-history import runs for
 * minutes) and shows up as the room filling in.
 */
export async function runRoomAction(ctx: ContainerContext, room: Container, action: RoomAction): Promise<void> {
    if (action.confirm && !(await ctx.ui.confirm(action.name, { description: action.confirm }))) {
        return;
    }
    try {
        const result = (await ctx.rpc({ containerId: room.id, action: action.id, permission: action.permission })) as
            | { message?: unknown; ok?: unknown }
            | undefined;
        const message = typeof result?.message === "string" ? result.message : action.name;
        ctx.ui.toast(message, { kind: result?.ok === false ? "warning" : "success" });
    } catch (error) {
        ctx.ui.toast(`${action.name} failed`, {
            kind: "error",
            description: error instanceof Error ? error.message : String(error)
        });
    }
}

/**
 * "I have read this room", from the menu rather than by opening it.
 *
 * The same `read` the conversation sends on open — upstream first, then the badge — but said out loud
 * when it fails, because here somebody asked for it.
 */
export async function markRoomRead(ctx: ContainerContext, room: Container): Promise<void> {
    try {
        await ctx.rpc({ containerId: room.id, action: "read" });
    } catch (error) {
        ctx.ui.toast("Could not mark the room as read", {
            kind: "error",
            description: error instanceof Error ? error.message : String(error)
        });
    }
}

/** The room's address in this product — the `/c/<id>` a document, a mail or another chat can follow. */
export async function copyRoomLink(ctx: ContainerContext, room: Container): Promise<void> {
    try {
        await navigator.clipboard.writeText(containerUrl(room.id));
        ctx.ui.toast("Link copied", { kind: "success" });
    } catch (error) {
        ctx.ui.toast("Could not copy the link", {
            kind: "error",
            description: error instanceof Error ? error.message : String(error)
        });
    }
}
