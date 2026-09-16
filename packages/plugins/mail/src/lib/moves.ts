import { containerUrl } from "@note/editor-document";
import type { ContainerContext } from "@note/plugin-api";
import type { FolderRole } from "./folders";

/**
 * Delete, Junk, Not junk and Empty (ADR 0164) — once, for every place that offers them.
 *
 * The buttons under a mail (`MailActions`), the folder's header (`MailList`) and the right-click menus
 * on a row and on a folder tile all ask the same service actions with the same questions first. They
 * used to be written where the button was; with a menu offering them too, a second copy of "Delete this
 * mail for good?" would be the one that drifts.
 */

export type MoveAction = "trash" | "junk" | "notJunk";

/** Which of the three a mail in a folder of this role is offered, in the order they are drawn. */
export function movesFor(role: FolderRole | undefined): MoveAction[] {
    if (role === "junk") {
        return ["trash", "notJunk"];
    }
    if (role === "trash" || role === "sent" || role === "drafts") {
        return ["trash"];
    }
    return ["trash", "junk"];
}

/** The label a move is drawn with. Delete in Trash deletes for good, and says so. */
export function moveLabel(action: MoveAction, role: FolderRole | undefined): string {
    if (action === "trash") {
        return role === "trash" ? "Delete for good" : "Delete";
    }
    return action === "junk" ? "Junk" : "Not junk";
}

/**
 * Moves one mail or a whole conversation — asking first when it cannot be undone — and says where it
 * went. The service moves it on the server and takes it out of the conversation; where it went arrives
 * with the next check, a moment later.
 *
 * `false` when the person said no. Rejects when the service refused, for the caller to show where the
 * press was made.
 */
export async function moveMail(
    ctx: ContainerContext,
    containerId: string,
    action: MoveAction,
    role: FolderRole | undefined
): Promise<boolean> {
    const forGood = action === "trash" && role === "trash";
    if (forGood) {
        const sure = await ctx.ui.confirm("Delete this mail for good?", {
            description: "It is removed from the server, not moved to Trash. This cannot be undone.",
            confirmLabel: "Delete"
        });
        if (!sure) {
            return false;
        }
    }
    await ctx.rpc({ containerId, action });
    const said = forGood
        ? "Deleted"
        : action === "trash"
          ? "Moved to Trash"
          : action === "junk"
            ? "Moved to Junk"
            : "Moved to Inbox";
    ctx.ui.toast(said, { kind: "success" });
    return true;
}

/** Whether a folder of this role has an Empty (ADR 0164): Trash and Junk, and nothing else. */
export function emptiable(role: FolderRole | undefined): boolean {
    return role === "trash" || role === "junk";
}

/**
 * Empties Trash or Junk: everything in it deleted from the server for good, after asking. `false` when
 * the person said no; rejects when the service refused.
 */
export async function emptyFolder(
    ctx: ContainerContext,
    folderId: string,
    role: FolderRole | undefined
): Promise<boolean> {
    const name = role === "junk" ? "Junk" : "Trash";
    const sure = await ctx.ui.confirm(`Empty ${name}?`, {
        description: `Every mail in ${name} is deleted from the server for good. This cannot be undone.`,
        confirmLabel: "Empty"
    });
    if (!sure) {
        return false;
    }
    await ctx.rpc({ containerId: folderId, action: "emptyFolder" });
    return true;
}

/**
 * A menu item's press, with its failure said out loud.
 *
 * A button under a mail has a line beside it to put an error on; a menu closes as it is pressed and
 * has nowhere, so a refusal is a toast.
 */
export async function fromMenu(ctx: ContainerContext, what: string, run: () => Promise<unknown>): Promise<void> {
    try {
        await run();
    } catch (error) {
        ctx.ui.toast(`${what} failed`, {
            kind: "error",
            description: error instanceof Error ? error.message : String(error)
        });
    }
}

/** A mail, a conversation or a folder's address in this product: the `/c/<id>` anything here can follow. */
export async function copyLink(ctx: ContainerContext, containerId: string): Promise<void> {
    await fromMenu(ctx, "Copying the link", async () => {
        await navigator.clipboard.writeText(containerUrl(containerId));
        ctx.ui.toast("Link copied", { kind: "success" });
    });
}
