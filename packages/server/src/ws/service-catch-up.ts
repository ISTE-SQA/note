import type { ContainerChanged, ServiceCatchUp, ServiceChanges } from "@note/protocol";
import { and, asc, eq, gt, inArray, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { ServicePrincipal } from "../auth/principal.js";
import type { AclService } from "../containers/acl.js";
import type { Database } from "../db/index.js";
import { containers } from "../db/schema.js";

/**
 * **A plugin service's catch-up** (2026-12-14): the `containerChanged` frames a service would have
 * been pushed since a feed position, answered from the rows themselves.
 *
 * A person's tab catches up through the change feed (`containersSince`, ADR 0135 §6), which is scoped
 * by that person's ACL. A service has no ACL; its authority is its type list (`AclService.resolveService`),
 * and what it is pushed live is a `containerChanged` per change to a container of those types — so
 * that is what it is answered with here, by the same rule: a row of one of its own types, or of a type
 * its own parent type and the child's manifest name each other for (a `link` in a mail folder).
 *
 * The kind is read off the row's latest state, because that is all a row keeps: `deleted` while it is
 * in the trash, `created` when it was made within the window the service may have missed (its age at
 * the position plus the settle window every position lags by, a minute at least), `updated`
 * otherwise. A container destroyed outright has no row to say whose type it was, and is not pushed to
 * a service live either.
 *
 * Bounded by {@link serviceCatchUpLimit}: a service that was gone long enough to miss more than that
 * reconciles in its `onReady`, which every reconnect runs anyway.
 */

/** The most changes one catch-up replays. */
const serviceCatchUpLimit = 2_000;

/**
 * The least margin a row's age is given before it is called `created`: the settle window may be a
 * couple of seconds (the dev stack), and a row taken for `updated` that was new is a change a
 * creation-only handler never hears, where one taken for `created` that was not is heard twice.
 */
const createdMarginMs = 60_000;

const parents = alias(containers, "parent");

/** One candidate row: changed past the position, and of the service's types or inside one of them. */
interface Candidate {
    id: string;
    parentId: string | null;
    type: string;
    createdAt: Date;
    deletedAt: Date | null;
}

/** What {@link serviceChangesSince} reads with. */
export interface ServiceCatchUpDeps {
    db: Database;
    acl: Pick<AclService, "serviceMayReachInside">;
    /** The change feed's settle window (`CHANGE_SETTLE_SECONDS`), in milliseconds. */
    settleMs: number;
}

/**
 * The `serviceChanges` answer to a service's `serviceCatchUp`: every container it may see that changed
 * past `request.since`, oldest change first, at most `limit` of them.
 */
export async function serviceChangesSince(
    deps: ServiceCatchUpDeps,
    service: ServicePrincipal,
    request: Pick<ServiceCatchUp, "since" | "ageMs">,
    limit = serviceCatchUpLimit
): Promise<ServiceChanges> {
    const answer: ServiceChanges = { channel: "system", type: "serviceChanges", changes: [], truncated: false };
    if (service.containerTypes.length === 0) {
        return answer;
    }
    const rows = await candidates(deps.db, service.containerTypes, request.since, limit + 1);
    answer.truncated = rows.length > limit;
    const createdAfter = Date.now() - request.ageMs - Math.max(deps.settleMs, createdMarginMs);
    const reach = new Map<string, Promise<boolean>>();
    for (const row of rows.slice(0, limit)) {
        if (!(await visible(deps, service, row, reach))) {
            continue;
        }
        answer.changes.push({ containerId: row.id, parentId: row.parentId, change: kindOf(row, createdAfter) });
    }
    return answer;
}

/** Rows changed past `since` of the service's types, or whose parent is: oldest change first. */
async function candidates(db: Database, types: string[], since: number, limit: number): Promise<Candidate[]> {
    return await db
        .select({
            id: containers.id,
            parentId: containers.parentId,
            type: containers.type,
            createdAt: containers.createdAt,
            deletedAt: containers.deletedAt
        })
        .from(containers)
        .leftJoin(parents, eq(parents.id, containers.parentId))
        .where(and(gt(containers.rev, since), or(inArray(containers.type, types), inArray(parents.type, types))))
        .orderBy(asc(containers.rev))
        .limit(limit);
}

/**
 * Whether the service is pushed this row live: its own type outright, or a child type the two
 * manifests agree on (`AclService.serviceMayReachInside`), asked once per parent and type.
 */
async function visible(
    deps: ServiceCatchUpDeps,
    service: ServicePrincipal,
    row: Candidate,
    reach: Map<string, Promise<boolean>>
): Promise<boolean> {
    if (service.containerTypes.includes(row.type)) {
        return true;
    }
    const key = `${row.parentId}|${row.type}`;
    let answer = reach.get(key);
    if (!answer) {
        answer = deps.acl.serviceMayReachInside(service, row.parentId, row.type);
        reach.set(key, answer);
    }
    return await answer;
}

/** The kind a row's latest state says, as {@link serviceChangesSince} describes it. */
function kindOf(row: Candidate, createdAfter: number): ContainerChanged["change"] {
    if (row.deletedAt) {
        return "deleted";
    }
    return row.createdAt.getTime() > createdAfter ? "created" : "updated";
}
