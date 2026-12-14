import type { ChatNode } from "@note/protocol";
import { inArray } from "drizzle-orm";
import type { Database } from "../db/index.js";
import { users } from "../db/schema.js";

/**
 * Who wrote what in a conversation, by name (security review 2026-12-14 M13).
 *
 * A chat can be shared, and every prompt in it carries its author. A turn runs as one person, and the
 * model is told who that is and whose words the others are — by display name, because "a message from
 * 0193…" is not something a model can reason about or a reader of its answer can follow.
 */

/** The distinct authors of the `user` nodes on a path, in order of first appearance. */
export function authorsOf(path: readonly ChatNode[]): string[] {
    const seen = new Set<string>();
    for (const node of path) {
        if (node.role === "user" && node.authorId) {
            seen.add(node.authorId);
        }
    }
    return [...seen];
}

/**
 * The display names of `ids`, by id. One query; an id with no row (an account since deleted) is simply
 * absent, and the caller names it as somebody else.
 */
export async function authorNames(db: Database, ids: readonly string[]): Promise<Map<string, string>> {
    const distinct = [...new Set(ids)];
    if (distinct.length === 0) {
        return new Map();
    }
    const rows = await db
        .select({ id: users.id, displayName: users.displayName })
        .from(users)
        .where(inArray(users.id, distinct));
    return new Map(rows.map((row) => [row.id, nameLine(row.displayName)]));
}

/** How long a name may be in a prompt. A display name is chosen by its owner, so it is text too. */
const nameChars = 60;

/** A display name as one short line, so a name cannot carry a paragraph into the prompt. */
function nameLine(name: string): string {
    const line = name.replace(/\s+/g, " ").trim();
    return line.length > nameChars ? `${line.slice(0, nameChars).trimEnd()}…` : line || "someone";
}
