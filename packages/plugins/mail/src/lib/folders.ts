import { text } from "./config";
import { ancestorOfType } from "./draft";
import { everyChild } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * The account's folders, in the order a mail client puts them, with an icon each.
 *
 * **The order is not the tree's.** The sidebar lists folders as the server named them, which puts
 * `Archive` above `INBOX` on most accounts and `Trash` in the middle. A mail client's rail is a
 * different claim: the three places you actually go — what arrived, what you sent, what you have not
 * finished — and then everything else. That is what `config.role` is for, written by the mirror from
 * what the server declares the folder is for (`\Sent`, `\Drafts`), because the name will not do it:
 * it is `Sent`, `Sent Items`, `Gesendete Objekte` or whatever this account calls it.
 */

export type FolderRole = "inbox" | "sent" | "drafts" | "junk" | "trash" | "archive";

export interface RailEntry {
    container: Container;
    role: FolderRole | undefined;
    label: string;
    /**
     * The glyph, as the `d` of one or more SVG paths. Inline, because a plugin's icons are its bundle.
     *
     * Only the folders that *have* a role get one. A rail of identical folder glyphs says nothing —
     * which is why the shell's own rail falls back to a letter for a workspace with no icon, and why
     * this does the same (see {@link RailEntry.initial}).
     */
    icon: string[] | undefined;
    /** The first letter, for a folder the server declares no purpose for: `A` for Archive-of-2019. */
    initial: string;
}

/** Read from a folder container, tolerant of a folder mirrored before roles were recorded. */
export function roleOf(folder: Container): FolderRole | undefined {
    const role = text(folder, "role");
    return role === "inbox" ||
        role === "sent" ||
        role === "drafts" ||
        role === "junk" ||
        role === "trash" ||
        role === "archive"
        ? role
        : undefined;
}

/**
 * Lucide's own outlines, as path data.
 *
 * Inline rather than imported: a plugin is loaded as a bundle of its own, and pulling an icon library
 * into it to draw six glyphs would cost more than the rest of this view put together.
 */
const icons: Record<FolderRole, string[]> = {
    inbox: [
        "M22 12h-6l-2 3h-4l-2-3H2",
        "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"
    ],
    sent: ["m22 2-7 20-4-9-9-4Z", "M22 2 11 13"],
    drafts: ["M12 20h9", "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"],
    archive: ["M2 4h20v5H2z", "M20 9v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9", "M10 13h4"],
    junk: [
        "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
        "M12 8v4",
        "M12 16h.01"
    ],
    trash: ["M3 6h18", "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6", "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"]
};

/** Where each role sits in the rail. Everything without one lands between the useful and the disposable. */
const rank: Record<FolderRole, number> = { inbox: 0, drafts: 1, sent: 2, archive: 4, junk: 5, trash: 6 };

/**
 * The rail, from the account's children.
 *
 * Stable rather than clever: the three named places first, in the order every mail client uses, then
 * the account's own folders as the server ordered them, then the two nobody opens on purpose. A folder
 * that cannot hold mail — a parent in a nested hierarchy — is still listed, because it is still a place
 * in the tree and refusing to draw it would leave a hole where the server has one.
 */
export function railEntries(folders: Container[]): RailEntry[] {
    return folders
        .map((container, index) => {
            const role = roleOf(container);
            const label = container.title;
            return {
                container,
                role,
                label,
                icon: role ? icons[role] : undefined,
                initial: [...label.trim()][0]?.toUpperCase() ?? "?",
                order: [role ? rank[role] : 3, index] as const
            };
        })
        .sort((left, right) => left.order[0] - right.order[0] || left.order[1] - right.order[1])
        .map(({ container, role, label, icon, initial }) => ({ container, role, label, icon, initial }));
}

/**
 * The account's inbox, found from anywhere inside it.
 *
 * Where a reader belongs once they have stopped writing. A mail that has been sent is gone from
 * `Drafts` along with the row it was, so a client that leaves you there leaves you looking at the gap
 * where your work used to be and makes you find your own way back; the inbox is the one place a mail
 * client is ever meant to be idle.
 *
 * Answers **nothing** rather than a guess for an account whose folders carry no roles — mirrored before
 * ADR 0155, or a server with no `SPECIAL-USE` and a name this plugin does not recognise. A caller that
 * gets nothing must stay where it is: picking "the first folder" would send somebody to `Archive`
 * after every send, which is worse than not moving them at all.
 */
export async function inboxFor(ctx: ContainerContext, from: Container): Promise<Container | undefined> {
    const account = await ancestorOfType(ctx, from, "mail-account");
    if (!account) {
        return undefined;
    }
    const children = await everyChild(ctx.containers, account.id).catch(() => [] as Container[]);
    return children.find((child) => child.type === "mail-folder" && roleOf(child) === "inbox");
}
