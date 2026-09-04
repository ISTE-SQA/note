import {
    isProjectedType,
    permissionAtLeast,
    shareableLevels,
    type ContainerSharing,
    type PermissionLevel,
    type ShareEntry,
    type ShareOverview,
    type UserSummary
} from "@note/protocol";
import { and, inArray, isNull, or, sql } from "drizzle-orm";
import type { Database } from "../db/index.js";
import { containers, users } from "../db/schema.js";
import { badRequest, forbidden, notFound } from "../http/errors.js";
import type { AclService } from "./acl.js";
import type { ContainerService } from "./service.js";

/**
 * Sharing, as the product presents it (Note.md §3.5, ADR 0116).
 *
 * `AclService` is the enforcement — one guard, grants, inheritance — and this is the **view of it a
 * person is shown and the rules about who may change it**. The two are deliberately separate: the
 * guard answers "may this request proceed" thousands of times a second and knows nothing about names,
 * owners or dialogs; this answers "who reaches this, who put them there, and may I alter that",
 * which is a handful of calls and needs all three.
 *
 * ## The rule this file exists to hold
 *
 * **Only the owner shares, and ownership never moves.** Every other permission model in the product
 * grows out of that one sentence:
 *
 * - A grant is made and withdrawn by the container's owner. Not by an `admin` grantee — an `edit` or
 *   even `admin` grant is *access*, not authority — and not by a platform administrator, whose role
 *   governs accounts and plugins and never anybody's content.
 * - A share travels down the containment tree, and so does ownership: whatever a collaborator creates
 *   inside a shared folder belongs to the folder's owner (`ContainerService.create`), so there is
 *   never a container of one person's inside another's subtree.
 * - Nothing moves between two people's trees (`ContainerService.assertMayReparent`). The gesture that
 *   would is answered with a **link** instead.
 *
 * Which leaves exactly one thing a recipient may do to a share: give it up ({@link leave}). That
 * cannot widen anything, so it needs nothing but a grant naming them.
 */
export class SharingService {
    constructor(
        private readonly db: Database,
        private readonly acl: AclService,
        private readonly containerService: ContainerService
    ) {}

    /**
     * What this account has shared and what has been shared with it — the sidebar's Shared section
     * and the marks in the tree, in one answer.
     *
     * Both halves are asked from the **grants**, never from the tree: the cost tracks how much this
     * account has shared rather than how much it owns, and the `withMe` half is by construction in
     * somebody else's tree, where a walk from this account's root would never reach it.
     */
    async overview(userId: string): Promise<ShareOverview> {
        const [byMe, withMe] = await Promise.all([this.acl.sharedByUser(userId), this.acl.sharedWithUser(userId)]);

        // One at a time rather than in a batch: each is a permission walk plus a child count, there
        // are as many as this person has been shared, and `get` is the one door that resolves a
        // container the way every other reader sees it. A grant whose container has gone in the
        // meantime is dropped rather than fatal — the sidebar is not the place to report a race.
        const containersShared = await Promise.all(
            withMe.map((entry) => this.containerService.get(userId, entry.containerId).catch(() => undefined))
        );
        const resolved = containersShared.filter((container) => container !== undefined);

        return {
            byMe,
            withMe: resolved,
            users: await this.summaries([...new Set(resolved.map((container) => container.ownerId))])
        };
    }

    /**
     * Who reaches one container, and whether this account may change that.
     *
     * Readable by anybody who can read the container, not only by its owner. Knowing who else can see
     * what you are looking at is part of reading it — a page in a folder somebody shared with the team
     * is a different thing to write in than a page nobody else has — and hiding it would leave the
     * dialog with nothing to say to the people a share is *about*.
     *
     * What that costs is bounded to a name and a level. `via` — which ancestor a grant comes from — is
     * filled in only for ancestors this account can itself read, so an inherited grant never discloses
     * the title of a folder further up somebody else's tree.
     */
    async sharing(userId: string, containerId: string): Promise<ContainerSharing> {
        const row = await this.containerService.row(containerId);
        const [own, inherited] = await Promise.all([
            this.acl.listGrants(containerId),
            row.inheritAcl ? this.acl.listInheritedGrants(containerId) : Promise.resolve([])
        ]);

        const direct = own
            .filter((grant) => grant.subjectType === "user")
            .map((grant) => ({ userId: grant.subjectId, level: grant.level, containerId }));
        const above = inherited
            .filter((grant) => grant.subject_type === "user")
            .map((grant) => ({ userId: grant.subject_id, level: grant.level, containerId: grant.container_id }));

        // The owner, everyone named in a grant, and — for the inherited half — the ancestors those
        // grants hang on, so the dialog can say where each one comes from.
        const [people, ancestors] = await Promise.all([
            this.summaries([row.ownerId, ...direct.map((grant) => grant.userId), ...above.map((g) => g.userId)]),
            this.ancestorTitles(
                userId,
                above.map((grant) => grant.containerId)
            )
        ]);
        const byId = new Map(people.map((person) => [person.id, person]));

        const entry = (grant: {
            userId: string;
            level: PermissionLevel;
            containerId: string;
        }): ShareEntry | undefined => {
            const user = byId.get(grant.userId);
            return user
                ? {
                      user,
                      level: grant.level,
                      containerId: grant.containerId,
                      via: grant.containerId === containerId ? null : (ancestors.get(grant.containerId) ?? null)
                  }
                : undefined;
        };

        const owner = byId.get(row.ownerId);
        if (!owner) {
            // `owner_id` is `not null` with a foreign key, so this is unreachable; it is here because
            // the alternative is a non-null assertion on a row the whole dialog is drawn from.
            throw notFound("No such container");
        }
        return {
            containerId,
            owner,
            mayManage: row.ownerId === userId,
            direct: direct.map(entry).filter((item) => item !== undefined),
            inherited: above.map(entry).filter((item) => item !== undefined)
        };
    }

    /**
     * Replaces who a container is shared with. The owner, and nobody else (see the class comment).
     *
     * Wholesale rather than a patch, which is what {@link AclService.replaceGrants} already does and
     * is honest about what the dialog is: a list somebody edited and pressed a button on. A partial
     * protocol would need a diff on the client and would race two people with the dialog open.
     */
    async share(
        userId: string,
        containerId: string,
        grants: readonly { subjectId: string; level: PermissionLevel }[]
    ): Promise<void> {
        const row = await this.requireOwner(userId, containerId);

        // A section has no content of its own to give — see `projectedContainerTypes`. Refused here
        // rather than left to disappoint the reader, who would otherwise be let through to a row
        // whose text is in a document they may not open.
        if (isProjectedType(row.type) && grants.length > 0) {
            throw badRequest("This is part of a document. Share the document, and what is in it follows.");
        }

        const seen = new Set<string>();
        for (const grant of grants) {
            if (grant.subjectId === row.ownerId) {
                // Granting the owner something is a no-op that reads as a real row in the dialog, and
                // it is the shape of a mistake — somebody trying to hand the tree over.
                throw badRequest("The owner already has full access and cannot be granted anything");
            }
            if (seen.has(grant.subjectId)) {
                throw badRequest("The same person is named twice");
            }
            seen.add(grant.subjectId);
            if (!(shareableLevels as readonly string[]).includes(grant.level)) {
                throw badRequest(`A share may be ${shareableLevels.join(", ")} — not ${grant.level}`);
            }
        }

        if (seen.size > 0) {
            const known = await this.db
                .select({ id: users.id })
                .from(users)
                .where(and(inArray(users.id, [...seen]), isNull(users.disabledAt)));
            if (known.length !== seen.size) {
                throw badRequest("No such person");
            }
        }

        await this.acl.replaceGrants(
            containerId,
            userId,
            grants.map((grant) => ({ subjectType: "user" as const, subjectId: grant.subjectId, level: grant.level }))
        );
    }

    /**
     * Breaks or restores inheritance — "this folder's own grants are the whole story from here down".
     *
     * The owner's, like every other write here, and for a reason of its own on top: the break is what
     * decides which tree document a subtree belongs to (ADR 0040), so a collaborator who could set it
     * would be splitting the owner's tree in two.
     */
    async setInherit(userId: string, containerId: string, inherit: boolean): Promise<void> {
        await this.requireOwner(userId, containerId);
        await this.acl.setInherit(containerId, inherit);
    }

    /**
     * Gives up a share — the recipient's own door out of somebody else's tree.
     *
     * It removes the caller's grants on that one container and nothing else, so it can only ever
     * narrow what the caller reaches. That is why it needs no ownership and no level: the worst it can
     * do is to the person doing it. A grant reaching them through an ancestor is untouched and stays
     * in force, and the answer says so, because otherwise the row would come straight back and read as
     * the button not working.
     */
    async leave(userId: string, containerId: string): Promise<{ stillShared: boolean }> {
        const row = await this.containerService.row(containerId);
        if (row.ownerId === userId) {
            throw forbidden("You own this. Delete it, or stop sharing it — you cannot leave it.");
        }
        const removed = await this.acl.removeGrantsFor(containerId, userId);
        if (removed === 0) {
            throw notFound("Nothing was shared with you here");
        }
        return { stillShared: permissionAtLeast(await this.acl.resolve(userId, containerId), "view") };
    }

    /**
     * The people this account may name in a share.
     *
     * A directory of everybody on the instance, which is a disclosure and is the point: you cannot
     * grant somebody something without naming them, and a share dialog that made you type an exact
     * address would be one people work around by sending links instead. It carries a name and an
     * address and nothing else ({@link UserSummary}), disabled accounts are left out, and `ids`
     * resolves what is already written down — the subjects of existing grants — whether or not they
     * match the search.
     *
     * **Ranked, not alphabetical.** A substring search over an instance with real history matches far
     * more than a page — every address containing an `r` is a match for `r` — so the order decides
     * what is found and what may as well not exist. Sorted by name, a search for "Robin" put twenty
     * accounts called `acct-1786904480144-owner@…` above Robin, which reads as the directory not
     * working. The person whose name or address *starts* with what was typed comes first, whoever
     * matches at a word boundary after that, and everything that merely contains it last.
     */
    async directory(options: { q?: string; ids?: readonly string[]; limit: number }): Promise<UserSummary[]> {
        const query = options.q?.trim();
        const ids = options.ids?.filter((id) => id.length > 0) ?? [];
        const matches = query
            ? or(
                  sql`${users.displayName} ilike ${"%" + escapeLike(query) + "%"}`,
                  sql`${users.email} ilike ${"%" + escapeLike(query) + "%"}`
              )
            : undefined;
        const wanted = ids.length > 0 ? inArray(users.id, [...ids]) : undefined;
        // Named ids are answered *as well as* the search, never filtered by it: the dialog asks with
        // both at once, and an id that fell out because somebody typed a letter would be a grant row
        // that lost its name mid-keystroke.
        const where = matches && wanted ? or(matches, wanted) : (matches ?? wanted);

        const rows = await this.db
            .select({ id: users.id, displayName: users.displayName, email: users.email })
            .from(users)
            .where(where ? and(isNull(users.disabledAt), where) : isNull(users.disabledAt))
            .orderBy(this.relevance(query, ids), sql`lower(${users.displayName})`, users.email)
            .limit(options.limit + ids.length);
        return rows;
    }

    /**
     * How well a row answers what was typed: 0 best, 4 worst.
     *
     * In SQL rather than in JavaScript because it has to run *before* the limit — ranking the page the
     * database happened to return is ranking the wrong twenty-five rows, which is the bug this exists
     * to fix.
     *
     * The word-boundary tier is a list of `like`s rather than a regular expression on purpose: every
     * separator an address or a name is built from is spelled out, and the term goes in as a bound
     * parameter with `like`'s own wildcards escaped. A `similar to` would be shorter and would turn a
     * bracket typed into the search box into a failed query.
     */
    private relevance(query: string | undefined, ids: readonly string[]) {
        const term = query?.toLowerCase() ?? "";
        if (term.length === 0) {
            return sql`0`;
        }
        const starts = escapeLike(term) + "%";
        const boundary = sql.join(
            [" ", ".", "_", "@", "+", "-"].flatMap((separator) => {
                const pattern = `%${escapeLike(separator + term)}%`;
                return [sql`lower(${users.displayName}) like ${pattern}`, sql`lower(${users.email}) like ${pattern}`];
            }),
            sql` or `
        );
        // An id the caller already named is not a search result at all — it is the dialog asking what
        // somebody it is already showing is called — so it is never crowded out by one.
        const named = ids.length > 0 ? sql`when ${inArray(users.id, [...ids])} then 0 ` : sql``;
        return sql`case
            ${named}when lower(${users.email}) = ${term} or lower(${users.displayName}) = ${term} then 1
            when lower(${users.displayName}) like ${starts} or lower(${users.email}) like ${starts} then 2
            when ${boundary} then 3
            else 4
        end`;
    }

    /** The container, if this account owns it. The one check every write in this file starts with. */
    private async requireOwner(userId: string, containerId: string) {
        // `view` first, so that a container this account cannot see at all answers 404 rather than
        // "you are not the owner", which would confirm it exists.
        await this.acl.require(userId, containerId, "view");
        const row = await this.containerService.row(containerId);
        if (row.ownerId !== userId) {
            throw forbidden("Only the owner may change who this is shared with");
        }
        return row;
    }

    private async summaries(ids: readonly string[]): Promise<UserSummary[]> {
        const wanted = [...new Set(ids)];
        if (wanted.length === 0) {
            return [];
        }
        return this.db
            .select({ id: users.id, displayName: users.displayName, email: users.email })
            .from(users)
            .where(inArray(users.id, wanted));
    }

    /** The titles of the ancestors an inherited grant hangs on — for the ones this account may read. */
    private async ancestorTitles(userId: string, ids: readonly string[]): Promise<Map<string, string>> {
        const wanted = [...new Set(ids)];
        if (wanted.length === 0) {
            return new Map();
        }
        const readable = await this.acl.filterReadable(userId, wanted);
        if (readable.size === 0) {
            return new Map();
        }
        const rows = await this.db
            .select({ id: containers.id, title: containers.title })
            .from(containers)
            .where(inArray(containers.id, [...readable]));
        return new Map(rows.map((row) => [row.id, row.title]));
    }
}

/** `%` and `_` are wildcards in `like`; a search for `a_b` must not match `axb`. */
function escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}
