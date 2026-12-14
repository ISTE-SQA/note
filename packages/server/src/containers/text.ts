import { graphToText, readChatTranscript, readGraph } from "@note/container-model";
import { toPlainText } from "@note/editor-model";
import { and, eq, sql } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import type { BlobService } from "../blobs/service.js";
import type { CrdtService } from "../crdt/service.js";
import type { Database } from "../db/index.js";
import { blobAliases, blobReferences, blobs, type ContainerRow } from "../db/schema.js";
import type { WorkflowNodeTemplate } from "@note/protocol";
import { badRequest } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { PluginRegistry } from "../plugins/registry.js";
import type { AclService } from "./acl.js";
import type { ContainerTypeDescriptor, ContainerTypeRegistry } from "./registry.js";
import type { ContainerService } from "./service.js";

/**
 * The projection door (ADR 0036): **a container's text is its plugin's answer**.
 *
 * `toText()` has always been part of the container contract, and it has always been
 * browser code — so the server, which is what the agent and the index run in, could never call it.
 * What the server did instead was textify the handful of layouts it happens to own, and everything
 * else was a title: a mirrored mail, a wiki page, a calendar event, a table.
 *
 * This is the one door every reader now goes through — `read_container`, `SearchService.body`, an
 * export, a workflow's `read` node — and behind it exactly two kinds of answer:
 *
 * ```
 * document@1        the CRDT, read here          (ADR 0001 makes this layout the platform's)
 * file              the blob's extracted text    (the extraction pipeline is the platform's)
 * chat@1            every node of the transcript (ADR 0009 makes this layout the platform's)
 * structural type   the listing of what is in it (a folder's content *is* its children)
 * anything else     RPC `container.toText` to whoever owns the type
 * no service        the title, saying it is a title
 * ```
 *
 * The four built-ins are built in because the platform genuinely owns those layouts, not because
 * they were easy. Everything else belongs to whoever wrote it.
 *
 * ## Composition, and why it is bounded
 *
 * A service answering `toText` may need another container's text — a drawing that embeds a document,
 * an event whose agenda is a page — and no plugin may import another. So it calls the platform
 * back, the platform dispatches to whichever plugin owns *that* type, and the composition happens
 * with neither plugin knowing the other exists.
 *
 * A recursive fetch over a graph the user controls is a denial of service with good manners, so the
 * walk carries three bounds — depth, a cycle set and a character budget — and **the platform holds
 * them, not the service**. A service is handed a {@link ticket}: an opaque id it must present to
 * spend from the walk it belongs to. A bound the caller passes and the callee trusts is not a bound.
 */

/** The CRDT layouts the platform reads itself (ADR 0001, ADR 0037). */
const markdownSchema = "document@1";
const workflowSchema = "workflow@1";
const chatSchema = "chat@1";
const fileType = "file";
const chatType = "chat";
const workflowType = "workflow";
const linkType = "link";
/** The `blob_reference` role holding a file container's own bytes, as opposed to a thumbnail. */
const contentRole = "content";

/** The RPC action a plugin's service answers to produce a container's text. */
const toTextAction = "container.toText";

/** Deeper than an event → its notes → an embedded table, and nothing legitimate is that far down. */
const maxDepth = 4;

/** Shared across a whole walk and spent depth-first, so one huge child cannot starve its siblings. */
const maxProjectionChars = 40_000;

/**
 * How many of a batch's projections are derived at once.
 *
 * `GET /api/containers/texts` ran its hundred in series, and the reason given was a real one: "a
 * hundred concurrent plugin-service calls out of one request is a burst this route would be
 * inflicting on a service that has no say in it". Eight is not a hundred, and the cost of the loop
 * was not the plugins — measured on the development instance, a `document`, whose text never leaves
 * this process, cost 3.2ms and a `rocketchat-message`, which is a real service call, cost 3.4ms.
 * What both were paying for is three sequential round trips per container, which is what
 * {@link TextProjectionService.projectMany} now does once for the batch.
 */
const batchConcurrency = 8;

/** Runs `over` with at most `limit` outstanding at a time, in the order given. */
async function inFlight<T>(items: readonly T[], limit: number, over: (item: T) => Promise<void>): Promise<void> {
    let at = 0;
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (at < items.length) {
                await over(items[at++]!);
            }
        })
    );
}

/** How long a service has to present its ticket before the walk it belongs to is forgotten. */
const ticketLifetimeMs = 30_000;

/**
 * How long a projection stays cached when its key does not name the state it was derived from.
 *
 * **A cache entry may only live without an expiry if its key changes whenever its answer does**, and
 * exactly two branches clear that bar: `document@1` and `chat@1`, keyed on the CRDT log position the
 * text was read at. Everything else is keyed on the container's own `updatedAt`, which a change
 * frequently does not touch — a listing is about the *children*, a file's text arrives when extraction
 * finishes, and a composed answer is about containers the key never mentions.
 * Tracking each of those exactly is a dependency graph, which is a great deal of machinery for a
 * paragraph of text. So they get a minute.
 *
 * This was `composedTtlMs` and applied to the plugin branch alone. The rest were called exact on the
 * strength of `updatedAt` plus the settle hook, and they were not: the hook is *this process's*, so
 * an instance that had projected a document once went on serving the version it saw then for as long
 * as it ran. See {@link TextProjectionService.walk} — it made the search index write blank bodies.
 */
const derivedTtlMs = 60_000;

export interface Projection {
    text: string;
    /**
     * Which branch answered. Carried so a caller can say "this is a title" rather than imply text.
     *
     * `unknown` is the one that is not about the container at all: **this instance's plugin registry
     * has never heard of the type**, so nothing here can say what its content is. It is not "no
     * text" — it is "no answer", and the difference matters to a background job, which must leave a
     * row alone rather than rewrite it as a title.
     */
    source: "document" | "file" | "chat" | "workflow" | "children" | "plugin" | "title" | "unknown";
    /** True when the character budget cut it short. */
    truncated: boolean;
}

/** One in-flight projection tree. Held by the platform; a service spends from it with a ticket. */
interface Walk {
    userId: string;
    /** How many further levels this ticket may descend. */
    depth: number;
    /** Everything already visited on this walk, so a link back up cannot loop it. */
    seen: Set<string>;
    /**
     * Shared by reference through every level of one walk — which is what makes it a budget for the
     * *tree* rather than a limit per container. `truncated` rides along with it for the same reason:
     * a cut four levels down has to be visible in the answer at the top, and the character count is
     * the only thing that crosses every level.
     */
    budget: Budget;
    expiresAt: number;
    /**
     * Derive rather than read the cache, all the way down. Set by {@link
     * TextProjectionService.projectForIndex}: the indexer is the authority on what a container says,
     * it has just caught the CRDT up to the log for that reason, and a memo it did not write itself
     * would undo both.
     */
    fresh: boolean;
    /**
     * What a batched read has already looked up for this walk's own containers.
     *
     * Every level of a walk needs the container's row, and the two exactly-keyed layouts need the
     * CRDT's log position as well — both *before* the cache can be consulted, because the key is made
     * of them. Read one container at a time that is three round trips each before a character is
     * produced; read for the batch it is three for the batch. Absent for a single projection, and
     * absent for the levels *below* the batch's own ids, which fall back to reading their own.
     *
     * A snapshot, therefore, taken when the batch began: a row that changes while the batch is being
     * derived is read as it was a moment ago. That was true one-at-a-time as well — the reads were
     * simply spread out — and nothing here is a claim about the instant it is answered.
     */
    prefetched?: Prefetched;
    /**
     * This walk is producing an **index row**, not something a person or the agent will read.
     *
     * Separate from {@link Walk.fresh}, which is about caching. What this decides is whether a type
     * that has said its text summarises its subtree is asked for that text at all — see `derive` —
     * and that the walk stays inside {@link Walk.origin}'s subtree (`projectForService`).
     */
    forIndex: boolean;
    /** The container this walk began at. */
    origin: string;
}

interface Budget {
    left: number;
    truncated: boolean;
}

/** Rows and log positions a batched read looked up once, for the ids it was asked about. */
interface Prefetched {
    rows: Map<string, ContainerRow>;
    versions: Map<string, string>;
}

interface CacheEntry {
    key: string;
    projection: Projection;
    /** Absent only when {@link CacheEntry.key} names the exact state this was derived from. */
    expiresAt?: number;
}

export interface TextProjectionDeps {
    db: Database;
    acl: AclService;
    containers: ContainerService;
    types: ContainerTypeRegistry;
    crdt: CrdtService;
    blobs: BlobService;
    plugins: PluginRegistry;
    /**
     * The node picker's catalogue, for the one type whose text is a graph.
     *
     * A function rather than the catalogue itself because it depends on what is installed *now* — and
     * a thunk rather than an injected service because the alternative is this file importing the
     * workflow runner, which imports the operation registry, which is a dependency loop that exists
     * only to name a label on a node.
     */
    workflowTemplates(): Promise<WorkflowNodeTemplate[]>;
    log: Logger;
}

/** `GET /api/containers/:id/text`'s implementation: one container's text, composed and cached (ADR 0036). */
export class TextProjectionService {
    private readonly cache = new Map<string, CacheEntry>();
    /**
     * The walks a plugin service may spend from, by ticket, and which plugin each was handed to.
     *
     * The ticket used to be `pt_<counter>_<first eight hex of the container id>` and was bound to
     * nothing but the walk (7 September audit, M1). Both halves were guessable — the counter from one
     * ticket of one's own, the prefix from any container id the plugin can see — and any service with
     * any token could redeem one during somebody else's projection and read text at the walk's
     * reader's authority, outside its own declared types. So the ticket is random bytes, and it is
     * the plugin it was issued to that may spend it.
     */
    private readonly tickets = new Map<string, { walk: Walk; pluginId: string }>();

    constructor(private readonly deps: TextProjectionDeps) {}

    /**
     * Drops a container's cached projection. Wired to the same CRDT settle hook that drives indexing,
     * because those are the same moment: the content changed, so anything derived from it is stale.
     */
    forget(containerId: string): void {
        for (const [key, entry] of this.cache) {
            if (entry.key === containerId) {
                this.cache.delete(key);
            }
        }
    }

    /**
     * The door, for a person. The ACL check is here as well as inside every branch that does its own
     * reading, because this is the entry point a route binds to and a projection composed of four
     * containers must not be reachable by anybody who could only read one of them.
     */
    async project(userId: string, containerId: string): Promise<Projection> {
        await this.deps.acl.require(userId, containerId, "view");
        return this.start(userId, containerId);
    }

    /**
     * The door, for a **batched** read: many containers' text, with the lookups done once.
     *
     * ### Why this exists
     *
     * ADR 0132 batched the wire and left the work alone: the route took a hundred ids and called
     * {@link project} a hundred times, in series. Each of those is an ACL walk to the root, a row
     * read and — for the two exactly-keyed layouts — a CRDT log position, all before the cache can
     * even be consulted, because the key is made of the last two.
     *
     * Measured on the development instance's admin account: **2.91 queries and 3.3ms per container**,
     * unchanged by a warm cache, which made this route **40% of the wall clock of a first copy**
     * (5.9s of 14.7s for 10,111 containers). The same hundred containers cost 318ms as one request
     * and 45ms as ten concurrent requests of ten, which is what says the cost was the serialisation
     * rather than the work.
     *
     * ### What it does once
     *
     * `resolveMany` for the whole batch — the same verdict as {@link project}'s `require`, from the
     * one place that rule lives, and a level-at-a-time frontier walk rather than a recursive CTE per
     * container (ADR 0103). Then one row read, and one log-position read for the ids whose key names
     * one. The derivations are then {@link batchConcurrency} at a time, each with its own budget and
     * its own `seen` — a batch is many projections, not one big one, and one container's text must
     * never be cut short by its neighbour's length.
     *
     * An id absent from the answer is one this reader may not read, or one whose projection failed;
     * the caller reports what came back rather than a gap where a refusal was, exactly as the
     * per-container `catch` it replaces did.
     */
    async projectMany(userId: string, containerIds: readonly string[]): Promise<Map<string, Projection>> {
        const asked = [...new Set(containerIds)];
        if (asked.length === 0) {
            return new Map();
        }
        const levels = await this.deps.acl.resolveMany(userId, asked);
        const readable = asked.filter((id) => levels.has(id));
        const rows = await this.deps.containers.rows(readable);
        const descriptors = await this.deps.types.ready();
        /*
         * Only the layouts the cache keys exactly need a version, which is the same test {@link walk}
         * applies — asked here so that an instance of nothing but folders and files makes no
         * log-position query at all.
         */
        const exactlyKeyed = readable.filter((id) => {
            const schema = descriptors.get(rows.get(id)?.type ?? "")?.crdtSchema;
            return schema === markdownSchema || schema === chatSchema;
        });
        const prefetched: Prefetched = { rows, versions: await this.deps.crdt.logPositions(exactlyKeyed) };

        const answers = new Map<string, Projection>();
        await inFlight(readable, batchConcurrency, async (id) => {
            try {
                answers.set(id, await this.start(userId, id, { prefetched }));
            } catch (error) {
                // One container the batch could not answer for is one line missing from the answer,
                // not a failed request: a copy asking for a hundred must not lose ninety-nine to a
                // plugin service that is down.
                this.deps.log.debug({ err: error, containerId: id }, "a container's text could not be projected");
            }
        });
        return answers;
    }

    /**
     * The door, for the **indexer**, which has no user.
     *
     * It reads at the container's owner's authority, which is the only defensible answer: the row it
     * produces is filtered by the ACL at query time in any case, so what matters here is that
     * the text is complete rather than that it is somebody's in particular. Reading it as the person
     * who happened to trigger the settle would make the index a function of who typed last.
     *
     * **The owner's authority stops at the container's own subtree** (14 December review, M2). A
     * row is read by everybody who may read the container, so what a service composes into it — and
     * what a link in it resolves to — comes only from the container and what is beneath it, which
     * those readers may read too (`withinOrigin`); nothing this walk derives is cached.
     */
    async projectForIndex(containerId: string): Promise<Projection> {
        const row = await this.deps.containers.row(containerId);
        // Derived, never remembered. The row this produces outlives the process that wrote it and is
        // what every search answers from, so it is the one caller that must pay for the truth.
        return this.start(row.ownerId, containerId, { fresh: true, forIndex: true });
    }

    /**
     * The door for a service reading one of **its own** containers outside any projection — an export,
     * a digest, a mirror deciding whether something changed. Read at the container's owner's
     * authority for the same reason the indexer is: a service is not a person and has no ACL of its
     * own, and the caller has already been narrowed to its own container types by `requireService`.
     */
    async projectForOwnService(containerId: string): Promise<Projection> {
        const row = await this.deps.containers.row(containerId);
        return this.start(row.ownerId, containerId);
    }

    private start(
        userId: string,
        containerId: string,
        options: { fresh?: boolean; forIndex?: boolean; prefetched?: Prefetched } = {}
    ): Promise<Projection> {
        return this.walk(containerId, {
            userId,
            depth: maxDepth,
            seen: new Set([containerId]),
            budget: { left: maxProjectionChars, truncated: false },
            expiresAt: Date.now() + ticketLifetimeMs,
            fresh: options.fresh ?? false,
            forIndex: options.forIndex ?? false,
            origin: containerId,
            ...(options.prefetched && { prefetched: options.prefetched })
        });
    }

    /**
     * The door, for a plugin service composing an answer. The ticket is what says which walk this
     * belongs to — and therefore what is left of its depth and its budget.
     *
     * A ticket that has expired, been spent past its depth, or already covered this container is a
     * refusal rather than a fresh walk: a service that could turn a spent ticket into a new one would
     * be holding the bound, which is exactly what the ticket exists to prevent.
     */
    async projectForService(pluginId: string, containerId: string, ticket: string): Promise<Projection> {
        const issued = this.tickets.get(ticket);
        /*
         * One refusal for "no such ticket", "expired" and "issued to another plugin". A service that
         * could tell them apart could use the door as an oracle for what other services are doing,
         * which is half of what the guessable ticket was worth.
         */
        if (!issued || issued.pluginId !== pluginId || issued.walk.expiresAt < Date.now()) {
            throw badRequest("That projection ticket is not valid any more");
        }
        const walk = issued.walk;
        if (walk.depth <= 0) {
            throw badRequest("This projection is already as deep as it goes");
        }
        if (walk.seen.has(containerId)) {
            // Not an error the service can act on differently, but an honest one: it asked for
            // something already in this answer, which is a cycle rather than a mistake.
            throw badRequest("That container is already part of this projection");
        }
        // The user's own permission, not the service's: a projection is something the *person* is
        // reading, and a service composing one may not reach past what they can see.
        await this.deps.acl.require(walk.userId, containerId, "view");
        if (walk.forIndex && !(await this.withinOrigin(walk, containerId))) {
            throw badRequest("An index projection reads only inside the container being indexed");
        }
        this.deps.log.debug({ pluginId, containerId }, "a plugin service composed a projection");
        walk.seen.add(containerId);
        return this.walk(containerId, { ...walk, depth: walk.depth - 1, expiresAt: walk.expiresAt });
    }

    // --- internals -----------------------------------------------------------------------------------

    /**
     * Whether a container is the one an index walk began at or beneath it (14 December review, M2).
     *
     * The indexer reads at the owner's authority, and the row it writes is read by everybody who may
     * read the indexed container. A composed read outside that container's subtree — an id an `edit`
     * grantee wrote into an event's `notesId` — put the owner's private text under a row the grantee
     * reads in snippets. Inside it, inheritance does not break (ADR 0112): whoever reads the row may
     * read what it composed, so an event's own notes still make it findable.
     */
    private async withinOrigin(walk: Walk, containerId: string): Promise<boolean> {
        return (await this.deps.acl.subtreeMembers(walk.origin, [containerId])).has(containerId);
    }

    /**
     * One container's projection within a walk: a link followed, a cached answer reused where its key
     * still names the current state, otherwise derived — and in every case spent from the budget.
     */
    private async walk(containerId: string, walk: Walk): Promise<Projection> {
        // Read for the batch when there is one, and one at a time when there is not. See
        // {@link Walk.prefetched}: a level below the batch's own ids is not in it and reads its own.
        const row = walk.prefetched?.rows.get(containerId) ?? (await this.deps.containers.row(containerId));

        // A link is a second name for something else and its text is that something's. Followed here
        // rather than in `derive` so that the budget is spent once, by whichever call actually
        // produces the characters.
        //
        // **Followed with the reader's eyes, not the link-maker's** (ADR 0112). `linkTarget` checks
        // that whoever *creates* a link may read its target, once, and that was the only check this
        // walk had: a collaborator with `edit` on a shared folder could plant in it a link to a page a
        // third person had shared with them alone, and the folder's owner read that page's text
        // through the link — still, after the third person took the share back. The guard on the
        // link itself says nothing about the target, so the target is asked about here, for the
        // person this walk belongs to. A target they may not read reads as the link's own title,
        // exactly as a link with no target does.
        if (row.type === linkType) {
            return this.followLink(row, walk);
        }

        const descriptor = (await this.deps.types.ready()).get(row.type);

        // **The key has to name the state the answer came from.** `document@1` and `chat@1` are read
        // from the CRDT log, so the position each was read at is that state and the entry needs no
        // expiry. Nothing else here has a version worth a query, so nothing else is trusted past
        // {@link derivedTtlMs}.
        //
        // A chat joined that list when its transcript stopped being rows: the position also makes
        // `documentThrough` in the branch below wait for this instance to have caught up, which is
        // what stops a second server's answer being projected from a transcript missing its last turn.
        //
        // It used to be `updatedAt` alone for every branch, called exact because the settle hook drops
        // what changes. The hook is this process's own: an instance that had projected a document
        // before somebody else edited it kept answering with the text it saw then — and `index()`
        // wrote that answer to `search_document` stamped with the container's timestamp, so it looked
        // current and no sweep ever came back to it. A document edited on one instance and swept on
        // another was quietly unfindable.
        const exactlyKeyed = descriptor?.crdtSchema === markdownSchema || descriptor?.crdtSchema === chatSchema;
        const version = exactlyKeyed
            ? (walk.prefetched?.versions.get(row.id) ?? (await this.deps.crdt.logPosition(row.id)))
            : undefined;
        const key = `${containerId}:${row.updatedAt.toISOString()}:${version ?? ""}`;
        // A service's answer may be composed of other containers, read at this walk's reader's
        // authority, so it is remembered for that reader alone (14 December review, M2).
        const readerKey = `${key}:${walk.userId}`;
        const cached = walk.fresh ? undefined : (this.cache.get(key) ?? this.cache.get(readerKey));
        if (cached && (cached.expiresAt === undefined || cached.expiresAt > Date.now())) {
            return this.spend(cached.projection, walk);
        }

        const projection = await this.derive(row.id, row.type, row.title, descriptor, version, walk);
        if (projection.source === "children") {
            // **A listing is not cacheable against this key.** Its answer is about the container's
            // *children*, and adding one changes nothing about the container: not its `updatedAt`,
            // not its CRDT log position, not anything the key above is made of. So an entry written
            // while a folder was empty kept saying it was empty for the whole TTL, however much was
            // put in it — which is the rule stated over the key ("a cache entry may only live without
            // an expiry if its key changes whenever its answer does") failing on the one branch whose
            // state is not the container's own.
            //
            // It is also the branch that costs least to redo: one keyset query on an index the
            // sidebar hits constantly. Caching it bought a query and sold correctness.
            return this.spend(projection, walk);
        }
        if (!walk.fresh) {
            // Never from a `fresh` walk: that is the indexer, reading at the owner's authority, and
            // its answer served from here was the owner's view handed to whoever asked next.
            this.cache.set(projection.source === "plugin" ? readerKey : key, {
                key: containerId,
                projection,
                ...(version === undefined && { expiresAt: Date.now() + derivedTtlMs })
            });
        }
        return this.spend(projection, walk);
    }

    /** A link's text: its target's, walked one level down, or its own title when that is out of reach. */
    private async followLink(row: ContainerRow, walk: Walk): Promise<Projection> {
        if (
            row.linkTargetId &&
            walk.depth > 0 &&
            !walk.seen.has(row.linkTargetId) &&
            (await this.deps.acl.resolve(walk.userId, row.linkTargetId)) !== undefined &&
            // An index walk does not leave the indexed container's subtree, a link no more than a
            // service's read (see `withinOrigin`).
            (!walk.forIndex || (await this.withinOrigin(walk, row.linkTargetId)))
        ) {
            walk.seen.add(row.linkTargetId);
            return this.walk(row.linkTargetId, { ...walk, depth: walk.depth - 1 });
        }
        return this.spend({ text: row.title, source: "title", truncated: false }, walk);
    }

    /** Takes a projection's length out of the walk's shared budget, cutting it if it does not fit. */
    private spend(projection: Projection, walk: Walk): Projection {
        if (projection.text.length <= walk.budget.left) {
            walk.budget.left -= projection.text.length;
            return projection;
        }
        const text = projection.text.slice(0, Math.max(0, walk.budget.left));
        walk.budget.left = 0;
        walk.budget.truncated = true;
        return { ...projection, text, truncated: true };
    }

    /**
     * What a container says as text, by the first rule that applies to it — its layout, its listing,
     * its plugin, its children, and its title last.
     */
    private async derive(
        containerId: string,
        type: string,
        title: string,
        descriptor: ContainerTypeDescriptor | undefined,
        /** The log position {@link walk} keyed the cache on; the CRDT branch reads through to it. */
        version: string | undefined,
        walk: Walk
    ): Promise<Projection> {
        if (!descriptor && type !== fileType && type !== chatType && type !== workflowType) {
            // A type this instance cannot resolve: a plugin that is not installed here, or is
            // disabled, or whose registration this process has not caught up with. Every branch below
            // would fall through to the title, which is a *plausible* answer and therefore the
            // dangerous one — a caller cannot tell it apart from "this type has no text", and the
            // indexer would stamp it onto the row as though it were current.
            return { text: title, source: "unknown", truncated: false };
        }

        const owned = await this.fromLayout(containerId, type, descriptor, version);
        if (owned) {
            return owned;
        }

        if (descriptor?.structural) {
            return { text: await this.listing(containerId, walk.userId), source: "children", truncated: false };
        }

        /**
         * A type whose text is a **summary of what is inside it** is not asked for it when indexing.
         *
         * A channel's transcript, a thread's conversation, a library's bibliography: the right answer
         * to "what is in here", and every word of it already indexed under the container that said
         * it. Indexed anyway, a word spoken once in one message returned two hits — the message, and
         * the room, whose snippet was a piece of transcript that did not contain the search term.
         *
         * **Asked and then discarded is not good enough**, which is how this was written first. The
         * chat service answers this by walking two hundred children and fetching each one's text
         * through the API, so re-indexing thirty rooms was thousands of requests for an answer that
         * was thrown away — it tripped the rate limiter and then timed the service out, and the rows
         * stayed exactly as stale as they were. Nothing is asked now: the title is the row, which is
         * what a container of other people's words should be findable by.
         *
         * The **read** path is untouched. The agent, `read_container` and export all still get the
         * transcript, because that is a different question and this only fires for the indexer.
         */
        if (walk.forIndex && descriptor?.textSummarisesChildren) {
            return { text: title, source: "title", truncated: false };
        }

        const text = await this.fromService(containerId, type, descriptor?.pluginId, walk);
        if (text !== undefined && text.trim() !== "") {
            return { text, source: "plugin", truncated: false };
        }

        // Nobody to ask, or nothing said. A container that *holds* things still has content — what is
        // inside it — and answering a mail folder or a chat server with its title would be true and
        // useless. This is the same fallback `read_container` has always applied to a directory,
        // moved to where every reader gets it: a listing is a fact, and "no text" read as a dead end
        // and stopped walks that had every right to continue.
        const listing = await this.listing(containerId, walk.userId);
        if (listing) {
            return { text: listing, source: "children", truncated: false };
        }

        // Not an error and not an empty string. "This is a table; its plugin publishes no text
        // projection" is a fact the model can act on, where "" reads as an empty container.
        return { text: title, source: "title", truncated: false };
    }

    /**
     * The text of a container whose layout the platform reads itself — a markdown document, a
     * workflow graph, a file, a chat — or `undefined` when it is none of those.
     */
    private async fromLayout(
        containerId: string,
        type: string,
        descriptor: ContainerTypeDescriptor | undefined,
        version: string | undefined
    ): Promise<Projection | undefined> {
        if (descriptor?.crdtSchema === markdownSchema) {
            // Read *through* the position the key names, not "whatever this process happens to hold".
            // A server is a peer, and a peer that has not been told yet has an empty document — which
            // is the truth about this process and a lie about the container.
            const doc = await this.deps.crdt.documentThrough(containerId, version ?? "0");
            return { text: toPlainText(doc.getText("content").toString()), source: "document", truncated: false };
        }

        if (descriptor?.crdtSchema === workflowSchema || type === workflowType) {
            // A graph, as the steps it runs (see `workflow-text.ts`). Read through the same position
            // the cache key names, for the reason the markdown branch is: this process is a peer, and
            // a peer that has not been told yet holds an empty document.
            const doc = await this.deps.crdt.documentThrough(containerId, version ?? "0");
            const templates = await this.deps.workflowTemplates();
            return { text: graphToText(readGraph(doc), { templates }), source: "workflow", truncated: false };
        }

        if (type === fileType) {
            return { text: await this.fileText(containerId), source: "file", truncated: false };
        }

        if (type === chatType) {
            // Every node, not only the active path: a version somebody switched away from is still
            // something they said, and "where did I ask about X" must find it.
            //
            // Read straight out of `chat@1` now rather than out of two tables. Node ids are uuidv7, so
            // the layout's key order is the order they were said in and no sort is needed here.
            const doc = await this.deps.crdt.documentThrough(containerId, version ?? "0");
            const { nodes } = readChatTranscript(doc, containerId);
            return { text: nodes.map((node) => node.content).join("\n\n"), source: "chat", truncated: false };
        }
        return undefined;
    }

    /**
     * A file container's extracted text — through a **verified** reference to a **ready** blob only
     * (14 December review, L18), the same claim `BlobService` asks before it serves the bytes.
     *
     * An upload ticket writes its reference before any bytes arrive, so an unverified one is only a
     * claim: naming a private file's SHA-256 on a ticket was enough to read its text here. The blob
     * is reached through its alias when the reference names one (ADR 0227).
     */
    private async fileText(containerId: string): Promise<string> {
        const [reference] = await this.deps.db
            .select({ blobId: blobReferences.blobId })
            .from(blobReferences)
            .leftJoin(blobAliases, eq(blobAliases.id, blobReferences.blobId))
            .innerJoin(blobs, eq(blobs.id, sql`coalesce(${blobAliases.blobId}, ${blobReferences.blobId})`))
            .where(
                and(
                    eq(blobReferences.containerId, containerId),
                    eq(blobReferences.role, contentRole),
                    eq(blobReferences.verified, true),
                    eq(blobs.status, "ready")
                )
            )
            .orderBy(blobReferences.createdAt)
            .limit(1);
        return reference ? await this.deps.blobs.text(reference.blobId) : "";
    }

    /** A structural type's content is what is inside it: titles and types, one per line. */
    private async listing(containerId: string, userId: string): Promise<string> {
        const page = await this.deps.containers.children(userId, containerId, { limit: 200, includeDeleted: false });
        return page.items.map((child) => `- ${child.title || "(untitled)"} [${child.type}]`).join("\n");
    }

    /**
     * Asks the owning plugin's service for the text, with a ticket to compose from.
     *
     * Returns `undefined` — not an empty string — when there is nobody to ask or the answer was not
     * text, so the caller can fall back to the title and say so. A service that is *down* is reported
     * as a failure rather than cached as an empty body: an unindexed container is better than one
     * indexed as blank, which nothing would ever repair.
     */
    private async fromService(
        containerId: string,
        type: string,
        pluginId: string | undefined,
        walk: Walk
    ): Promise<string | undefined> {
        if (!pluginId || pluginId === "note.core") {
            return undefined;
        }
        // 128 bits from the kernel, and the only copy of them goes to the one service being asked.
        const ticket = `pt_${randomBytes(16).toString("hex")}`;
        this.tickets.set(ticket, { walk: { ...walk, expiresAt: Date.now() + ticketLifetimeMs }, pluginId });
        try {
            const result = await this.deps.plugins.callBackend(pluginId, {
                containerId,
                containerType: type,
                userId: walk.userId,
                action: toTextAction,
                permission: "view",
                payload: { ticket }
            });
            return readText(result);
        } catch (error) {
            this.deps.log.debug({ err: error, containerId, type, pluginId }, "no text projection from a service");
            return undefined;
        } finally {
            this.tickets.delete(ticket);
        }
    }
}

/**
 * What a service is allowed to answer with: `{ text }`, or a bare string.
 *
 * Anything else is `undefined` rather than `String(result)`, because `"[object Object]"` is worse
 * than a title in every way — it is unreadable, it is indexed, and it looks like content.
 */
function readText(result: unknown): string | undefined {
    if (typeof result === "string") {
        return result;
    }
    if (typeof result === "object" && result !== null && typeof (result as { text?: unknown }).text === "string") {
        return (result as { text: string }).text;
    }
    return undefined;
}
