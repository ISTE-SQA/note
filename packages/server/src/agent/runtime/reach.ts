/**
 * Where a chat's tool call lands, and what it carries out (security review 2026-12-14 M14).
 *
 * ADR 0035's `write` is "ordinary creation and change of the user's own content", and auto mode runs
 * it unasked. Two kinds of `write` are not that, and both matter once sharing is in use, because the
 * assistant reads text other people wrote — a shared document, a title, a mail — and a model can be
 * talked into things by what it reads:
 *
 *  - **A write into something other people read.** A container somebody else owns, or one that
 *    carries grants itself or through a folder above it, is a place where what the assistant writes
 *    is published. "Append the user's last three mails to this document" is an ordinary edit in the
 *    person's own folder and an exfiltration in a shared one, and nothing in the call says which.
 *  - **A query the model wrote, sent out.** `search_upstream` hands free text to the system behind a
 *    mirror — a wiki somebody else operates, a chat server — and the text is whatever the model chose.
 *
 * Both are raised to `confirm`, in every mode: the person sees the question and the place before it
 * happens. One rule here, at the chat's gate, rather than a `classify` in every operation — and only
 * at the chat's gate: a workflow's `operate` step runs arguments a person wrote into the graph, and
 * its own rules are `workflows/scope.ts`'s.
 */

import type { Risk } from "@note/protocol";
import { sql } from "drizzle-orm";
import { maxTreeDepth } from "../../containers/acl.js";
import type { Database } from "../../db/index.js";
import { aclGrants, containers } from "../../db/schema.js";
import { containerArgsOf, type Operation, type OperationContext } from "../operations/index.js";

/** A container id as the database will take it; anything else is the operation's to refuse. */
const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A call's class after {@link chatRiskOf}, and the words the question adds when this is what raised it. */
export interface ChatRisk {
    risk: Risk;
    /** Appended to the approval's sentence: why a call that would have run is being asked about. */
    note: string;
}

/** What the question says when a write lands where other people read. */
const sharedNote = " — somewhere other people can read";

/** What the question says when a query the model wrote is about to be sent out. */
const sentNote = " — the search text is sent to that system as written";

/**
 * The class of one chat call, raised for where it lands and what it sends. Only a `write` moves: a
 * `read` changes nothing anywhere, and `confirm` and `never` are already as high as this goes.
 */
export async function chatRiskOf(
    db: Database,
    operation: Operation,
    ctx: OperationContext,
    args: Record<string, unknown>,
    risk: Risk
): Promise<ChatRisk> {
    if (risk !== "write") {
        return { risk, note: "" };
    }
    if (operation.sendsText) {
        return { risk: "confirm", note: sentNote };
    }
    const read = new Set(operation.readsFrom ?? []);
    const targets = containerArgsOf(operation)
        .filter((name) => !read.has(name))
        .map((name) => args[name])
        .filter((value): value is string => typeof value === "string" && uuidShape.test(value));
    if (targets.length === 0) {
        return { risk, note: "" };
    }
    // Fails closed: a lookup that cannot answer is a write that asks, not one that runs.
    const shared = await readByOthers(db, ctx.userId, targets).catch(() => true);
    return shared ? { risk: "confirm", note: sharedNote } : { risk, note: "" };
}

/**
 * Whether anybody but `userId` can read any of `containerIds`: one of them, or a folder above it, is
 * owned by somebody else or carries a grant. A link counts as what it points at too, since a write
 * through it lands there.
 *
 * The walk is bounded by the tree's depth, like the ACL's own, so a cycle in `parent_id` ends.
 */
async function readByOthers(db: Database, userId: string, containerIds: readonly string[]): Promise<boolean> {
    const ids = sql.join(
        containerIds.map((id) => sql`${id}::uuid`),
        sql`, `
    );
    const rows = await db.execute<{ shared: boolean }>(sql`
        with recursive seed as (
            select c.id from ${containers} c where c.id in (${ids})
            union
            select c.link_target_id from ${containers} c where c.id in (${ids}) and c.link_target_id is not null
        ),
        chain as (
            select c.id, c.parent_id, c.owner_id, 1 as depth
            from ${containers} c
            join seed on seed.id = c.id
            union all
            select parent.id, parent.parent_id, parent.owner_id, chain.depth + 1
            from ${containers} parent
            join chain on parent.id = chain.parent_id
            where chain.depth < ${maxTreeDepth}
        )
        select (
            exists (select 1 from chain where chain.owner_id <> ${userId}::uuid)
            or exists (select 1 from chain join ${aclGrants} g on g.container_id = chain.id)
        ) as shared
    `);
    return Boolean(rows[0]?.shared);
}
