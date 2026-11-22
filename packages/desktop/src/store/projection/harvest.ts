import { containerSchema, type Container } from "@note/protocol";

/**
 * Reading containers out of a stored answer, whatever shape it has (ADR 0041).
 *
 * Pure: a parsed JSON value in, every container-shaped object in it out, each with the dates the
 * index sorts by and — when the platform's own schema says it is one — the whole DTO. A module of
 * its own because it is the one part of the projection that touches neither the database nor the
 * queue, and the part that has to keep up with the platform's answers.
 */

/**
 * A container as a stored answer describes it, and **how completely**.
 *
 * The first six fields are what any mention of a container carries — a search hit, an embed card, a
 * plugin's own payload — and they are enough to find it. `container` is the whole DTO, present only
 * when the answer was one the platform composed as a container: a listing's items, a batch read, a
 * single `GET`. See `database.ts` on `complete` for why the two may not be merged.
 */
export interface Harvested {
    id: string;
    parentId: string | null;
    type: string;
    title: string;
    icon: string | null;
    deletedAt: string | null;
    updatedAt: string;
    /**
     * The dates a reader is shown and a date filter compares against: the source's where this stands
     * for something in another system, ours otherwise (ADR 0184).
     *
     * Resolved in {@link harvest} rather than here, because what an answer carries differs by shape —
     * a container has all four dates, a search hit has the two the server already resolved — and the
     * index wants one answer either way.
     */
    shownCreatedAt: string;
    shownUpdatedAt: string;
    container: Container | undefined;
}

/**
 * Every container-shaped object anywhere in a stored answer, however it was wrapped.
 *
 * `{ items: [...] }` is a page of children, `{ hits: [...] }` is a search answer, a container is
 * itself, and a workspace holds a tree of them. Rather than name those shapes — which would make this
 * a second copy of the platform's DTOs, out of date the first time one changes — anything with an
 * `id`, a `type` and a `title` is taken as a container and everything else is descended into.
 */
export function harvest(value: unknown): Harvested[] {
    if (Array.isArray(value)) {
        return value.flatMap(harvest);
    }
    if (typeof value !== "object" || value === null) {
        return [];
    }
    const record = value as Record<string, unknown>;
    const found: Harvested[] = [];
    if (typeof record.id === "string" && typeof record.type === "string" && typeof record.title === "string") {
        found.push({
            id: record.id,
            parentId: typeof record.parentId === "string" ? record.parentId : null,
            type: record.type,
            title: record.title,
            icon: typeof record.icon === "string" ? record.icon : null,
            deletedAt: typeof record.deletedAt === "string" ? record.deletedAt : null,
            // A container with no timestamp sorts last rather than *now*: an empty query is answered
            // "most recently changed first", and a missing value that read as the present would put
            // whatever the harvest understood least at the top of it.
            updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date(0).toISOString(),
            ...shownDates(record),
            container: whole(record)
        });
    }
    for (const nested of Object.values(record)) {
        if (Array.isArray(nested) || (typeof nested === "object" && nested !== null)) {
            found.push(...harvest(nested));
        }
    }
    return found;
}

/**
 * The two dates the index sorts and filters by, out of whatever shape the answer had.
 *
 * A **container** carries all four and the rule is the platform's own: the source's date where there
 * is one, ours otherwise. A **search hit** carries two that the server has already resolved this way,
 * and no source pair — so the same expression reads them unchanged. Anything else is a mention with
 * one timestamp at best, and falls back to it.
 */
function shownDates(record: Record<string, unknown>): { shownCreatedAt: string; shownUpdatedAt: string } {
    const at = (key: string): string | undefined =>
        typeof record[key] === "string" ? (record[key] as string) : undefined;
    const epoch = new Date(0).toISOString();
    const updated = at("sourceUpdatedAt") ?? at("sourceCreatedAt") ?? at("updatedAt") ?? epoch;
    return { shownCreatedAt: at("sourceCreatedAt") ?? at("createdAt") ?? updated, shownUpdatedAt: updated };
}

/**
 * The DTO, when this object is one — decided by **the platform's own schema** and not by a second
 * list of field names here.
 *
 * That is the point of parsing rather than picking: a column added to a container reaches this table
 * the day the schema gains it, and a shape that merely resembles a container fails to parse instead
 * of arriving as one with invented columns. `snapshot.ts` used to keep a second hand-written version
 * of this and the two had already drifted by four fields.
 *
 * Gated on `permission` first because {@link harvest} calls this for every object in every response
 * it sees, and a `safeParse` per node of a five-hundred-item listing is not free. Nothing but a
 * container DTO carries a `permission` beside an `id`, and a partial mention never carries one.
 */
function whole(record: Record<string, unknown>): Container | undefined {
    if (typeof record.permission !== "string" || typeof record.sortKey !== "string") {
        return undefined;
    }
    const parsed = containerSchema.safeParse(record);
    return parsed.success ? parsed.data : undefined;
}
