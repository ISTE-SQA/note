import {
    deriveTitle,
    documentCodeBlocks,
    documentSections,
    findEmbeds,
    toPlainText,
    type EmbedMode
} from "@note/editor-model";
import { eq, inArray, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Actor } from "../auth/principal.js";
import type { CrdtService } from "../crdt/service.js";
import type { Database } from "../db/index.js";
import { containerReferences, containers } from "../db/schema.js";
import type { Logger } from "../logger.js";
import type { AclService } from "./acl.js";
import type { ContainerTypeRegistry } from "./registry.js";
import type { ContainerChangeEvent, ContainerService } from "./service.js";
import type { TreeService } from "./tree.js";
import { codeType, sectionType } from "./projection/section-pairing.js";
import {
    containedByDocument,
    reconcileSectionLevel,
    type Removal,
    type SectionLevel,
    type Transaction
} from "./projection/sections.js";
import type { Demolition } from "./service/demolition.js";

/**
 * What the server derives from a container's CRDT document without a browser in the loop:
 * the denormalised title, the `container_reference` mirror and the text projection.
 *
 * It runs for containers whose CRDT layout is `document@1` and no others, because deriving anything
 * requires knowing that layout — one Loro text container named `content` holding markdown source
 * (ADR 0001) — and it is the only one the platform itself knows. Every other type's projection is its
 * plugin's `toText()`, which is browser code; the server does not call into plugin frontends, so for
 * those types it answers with what it can honestly say, which is nothing.
 *
 * The test used to be `type === "document"`. It is the *schema* now, which is what makes a mirrored
 * mail message searchable and readable by the agent the moment the mail service writes it (ADR 0010):
 * a `mail-message` declares `document@1`, so everything derived from a document is derived from it
 * too, with no code here knowing that mail exists.
 */

/** What one settle did to `container_reference`: the targets whose edge went, and whose edge came. */
interface ReferenceChanges {
    dropped: string[];
    returned: string[];
}

/** The CRDT layout this projection understands. */
const markdownSchema = "document@1";
/** The Loro text container holding a document's markdown source. */
const contentContainer = "content";
/**
 * The placeholder a new document is created with. Together with the empty string it is the complete
 * set of titles the server considers unclaimed — see {@link DocumentProjection.applyDerivedTitle}.
 */
const untitled = "Untitled";

/**
 * The containers a source embeds, each with the mode of its first embed.
 *
 * One row per target: the mirror answers "does this container reference that one", and a
 * document that embeds the same container twice references it once. The first occurrence
 * decides the mode, which is also the one a reader meets first.
 */
function wantedReferences(source: string): Map<string, EmbedMode> {
    const wanted = new Map<string, EmbedMode>();
    for (const embed of findEmbeds(source)) {
        if (!wanted.has(embed.ref.containerId)) {
            wanted.set(embed.ref.containerId, embed.ref.mode);
        }
    }
    return wanted;
}

/** The wanted reference targets that are rows; no query at all when nothing is wanted. */
async function liveTargets(tx: Transaction, wanted: ReadonlyMap<string, EmbedMode>): Promise<Set<string>> {
    // Targets that do not exist are skipped rather than inserted and left to the foreign key.
    // A user can embed a container that was later deleted, or paste one copied from another
    // installation, and neither may cost them their document. The ids themselves are safe to
    // query with: the dialect only recognises an embed whose target parses as an id, so
    // nothing shaped unlike a uuid ever reaches here.
    const live = new Set<string>();
    if (wanted.size > 0) {
        const rows = await tx
            .select({ id: containers.id })
            .from(containers)
            .where(inArray(containers.id, [...wanted.keys()]));
        for (const row of rows) {
            live.add(row.id);
        }
    }
    return live;
}

/** Derives a `document@1` container's title, reference mirror and section tree whenever it settles. */
export class DocumentProjection {
    constructor(
        private readonly db: Database,
        private readonly crdt: CrdtService,
        private readonly acl: AclService,
        private readonly containers: ContainerService,
        private readonly types: ContainerTypeRegistry,
        private readonly log: Logger
    ) {}

    /**
     * The tree documents (ADR 0003), which the sections this derives are placed in like everything
     * else. Attached rather than injected for the reason `ContainerService` attaches it: the tree
     * service needs a sync hub to publish through, and that is built after this.
     */
    private tree: TreeService | undefined;

    attachTree(tree: TreeService): void {
        this.tree = tree;
    }

    /**
     * Whether this type's content is markdown the platform can read. An unknown type — a plugin
     * uninstalled since the container was made — answers no rather than throwing: the projection is
     * best-effort by construction, and its callers are background jobs.
     *
     * Public because two callers outside this class have to ask the same question and were each
     * answering it with `type === "document"` instead: the search indexer, which decided what to put
     * in a `search_document` body, and the agent's `read_container`, which decided whether to read a
     * container at all. Both were therefore blind to every *other* `document@1` type — a mirrored
     * mail, a wiki page, a chat message — which is the shape of the bug rather than a detail of it.
     * One predicate, in the class that owns the layout.
     */
    async isMarkdown(type: string): Promise<boolean> {
        const descriptor = (await this.types.ready()).get(type);
        return descriptor?.crdtSchema === markdownSchema;
    }

    /**
     * Subscribes to the CRDT service's settle hook and returns the unsubscribe. Derived state follows
     * a burst of edits rather than each one: a document is parsed once per pause in typing.
     */
    start(): () => void {
        return this.crdt.onSettled(async ({ containerId, kind }) => {
            if (kind !== "content") {
                // The tree document describes the hierarchy, which is already denormalised into
                // `container` by the service that writes it.
                return;
            }
            await this.project(containerId);
        });
    }

    /**
     * The text projection, answered from the server's own copy of the CRDT. Goes through the one
     * ACL guard like every other read (CLAUDE.md §4.2) and adds no check of its own.
     */
    async text(actor: Actor, containerId: string): Promise<string> {
        await this.acl.requireActor(actor, containerId, "view");
        const row = await this.containers.row(containerId);
        return (await this.isMarkdown(row.type)) ? toPlainText(await this.source(containerId)) : "";
    }

    /**
     * Whether `targetId` may be embedded inside `containerId` without closing a loop.
     *
     * A cycle of embeds is not a bad edge in a graph, it is a renderer that mounts containers until
     * the tab dies: an embed mounts the target, which mounts its own embeds, and a document that
     * reaches itself has no bottom. The shell has a last-resort guard at mount time (`ui.embed` walks
     * the chain of hosts above it), but a guard that fires after the fact leaves a placeholder in
     * somebody's document where they wanted content. This is the half that stops it being written.
     *
     * Only `embed` edges are walked. A **link** is a badge — an icon, a name and a click — and mounts
     * nothing, so a link may point anywhere, including straight back at its own document.
     *
     * The mirror is derived on a settle, so this trails a burst of typing by a debounce. That makes it
     * a check against everything already written rather than against a keystroke landing now, which is
     * why the mount-time guard stays.
     */
    async canEmbed(actor: Actor, containerId: string, targetId: string): Promise<boolean> {
        await this.acl.requireActor(actor, containerId, "view");
        if (containerId === targetId) {
            return false;
        }
        // Reachability from the target: if the thing being embedded already renders this container,
        // however far down, then putting it in here closes the loop. `UNION` rather than `UNION ALL`
        // is what terminates the walk on a graph that may already contain a cycle among others.
        const reached = await this.db.execute<{ ok: number }>(sql`
            WITH RECURSIVE reachable(id) AS (
                SELECT ${targetId}::uuid
                UNION
                SELECT reference.target_container_id
                FROM container_reference reference
                JOIN reachable ON reference.source_container_id = reachable.id
                WHERE reference.mode = 'embed'
            )
            SELECT 1 AS ok FROM reachable WHERE id = ${containerId}::uuid LIMIT 1
        `);
        // postgres.js hands back the rows themselves rather than a result object wrapping them.
        return reached.length === 0;
    }

    /**
     * Whether `parentId` is `page`, or leads to it through containers the platform derives from
     * `page`'s own content — its sections and its code blocks, and nothing else.
     *
     * The bound is what makes this safe on a tree somebody has built a loop into by hand: a document
     * nested past it is not a document anybody is reading, and stopping is the same answer as saying
     * no. A parent that cannot be read stops it too.
     */
    private async filedInside(parentId: string | null, page: string): Promise<boolean> {
        let next = parentId;
        for (let step = 0; next !== null && step < 8; step += 1) {
            if (next === page) {
                return true;
            }
            const [parent] = await this.db
                .select({ type: containers.type, parentId: containers.parentId })
                .from(containers)
                .where(eq(containers.id, next))
                .limit(1);
            if (!parent || (parent.type !== sectionType && parent.type !== codeType)) {
                return false;
            }
            next = parent.parentId;
        }
        return false;
    }

    /** Recomputes everything derived from one document. Safe to run again at any time. */
    async project(containerId: string): Promise<void> {
        const [row] = await this.db
            .select({
                id: containers.id,
                type: containers.type,
                title: containers.title,
                parentId: containers.parentId,
                rootId: containers.rootId,
                ownerId: containers.ownerId,
                deletedAt: containers.deletedAt
            })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);

        if (!row || !(await this.isMarkdown(row.type))) {
            return;
        }

        const source = await this.source(containerId);
        await this.applyDerivedTitle(row, source);
        const moved = await this.reconcileReferences(containerId, source);
        // **Not for a page in the trash.** Its parts went there with it, without a subject of their
        // own — exactly what a collected part looks like — so a settle that arrived after the delete
        // (the page's last edit, a peer catching up) met the embed of a picture pasted a moment before
        // as an edge coming back, and restored the picture; with its page gone the restore lifted it
        // to the nearest live ancestor, and the picture outlived its document in the home folder. A
        // trashed page's text decides nothing about what is in it: the parts stay with the page, and
        // restoring the page is what brings them back.
        if (row.deletedAt === null) {
            // Before the sections, so that a part coming back out of the trash is a live row by the
            // time they are reconciled and can be filed under the heading it was put back under.
            await this.collectParts(row, moved);
        }
        await this.reconcileSections(row, source);
    }

    // --- internals ---------------------------------------------------------------------------------

    private async source(containerId: string): Promise<string> {
        const doc = await this.crdt.document(containerId, "content");
        return doc.getText(contentContainer).toString();
    }

    /**
     * Adopts the document's first heading as its title — but only while nobody has claimed the title
     * themselves.
     *
     * This is a decision, not an oversight. A title a user typed in the sidebar is an instruction, and
     * a derived one is a convenience; a document called "Q3 planning" whose body happens to open with
     * "# Notes from the call" must keep the name its owner gave it. So the derived title fills in an
     * empty title or the placeholder a new document is created with, and never overwrites anything
     * else. The consequence, accepted knowingly, is that editing the heading of a document that was
     * named from a heading no longer renames it — at which point the sidebar is the one place a title
     * is decided, which is the less surprising of the two behaviours.
     */
    private async applyDerivedTitle(
        row: { id: string; title: string; parentId: string | null },
        source: string
    ): Promise<void> {
        if (row.title !== "" && row.title !== untitled) {
            return;
        }
        const derived = deriveTitle(source);
        if (!derived || derived === row.title) {
            return;
        }

        await this.db
            .update(containers)
            .set({ title: derived, updatedAt: new Date() })
            .where(eq(containers.id, row.id));

        // The same frame a rename emits, so an open sidebar renders the new title without being told
        // that this one came from the document rather than from a user.
        this.containers.emit({ containerId: row.id, parentId: row.parentId, change: "updated" });
        this.log.debug({ containerId: row.id, title: derived }, "derived a document title");
    }

    /**
     * Brings `container_reference` into line with the embeds in the source. Reconciled rather
     * than replaced: the rows carry ids and a `createdAt`, and deleting and reinserting an unchanged
     * edge would make every backlink look newly created on every keystroke burst.
     *
     * It answers with the edges that moved, because an edge appearing or disappearing is the only
     * moment anything can become — or stop being — a part of this page. {@link collectParts} is what
     * that means.
     */
    private async reconcileReferences(sourceContainerId: string, source: string): Promise<ReferenceChanges> {
        const wanted = wantedReferences(source);

        const dropped: string[] = [];
        const returned: string[] = [];

        await this.db.transaction(async (tx) => {
            const existing = await tx
                .select({
                    id: containerReferences.id,
                    targetContainerId: containerReferences.targetContainerId,
                    mode: containerReferences.mode
                })
                .from(containerReferences)
                .where(eq(containerReferences.sourceContainerId, sourceContainerId));

            const live = await liveTargets(tx, wanted);

            const stale = existing.filter((row) => !live.has(row.targetContainerId));
            dropped.push(...stale.map((row) => row.targetContainerId));
            if (stale.length > 0) {
                await tx.delete(containerReferences).where(
                    inArray(
                        containerReferences.id,
                        stale.map((row) => row.id)
                    )
                );
            }

            const byTarget = new Map(existing.map((row) => [row.targetContainerId, row]));
            const added: { id: string; sourceContainerId: string; targetContainerId: string; mode: string }[] = [];
            for (const targetContainerId of live) {
                const mode = wanted.get(targetContainerId)!;
                const current = byTarget.get(targetContainerId);
                if (!current) {
                    added.push({ id: uuidv7(), sourceContainerId, targetContainerId, mode });
                } else if (current.mode !== mode) {
                    // Updated in place: the edge is the same edge, only rendered differently.
                    await tx.update(containerReferences).set({ mode }).where(eq(containerReferences.id, current.id));
                }
            }
            if (added.length > 0) {
                // `placement` stays null. It is opaque to the platform and the source's own copy of
                // the reference — the embed in the text — is what says where it sits, so recording an
                // offset here would only be a second answer that the next keystroke invalidates.
                await tx.insert(containerReferences).values(added);
                returned.push(...added.map((row) => row.targetContainerId));
            }
        });
        return { dropped, returned };
    }

    /**
     * **A part of a page goes with the text that held it** (ADR 0011).
     *
     * A picture pasted into a document, a file dropped into it, a table made on it: each is a
     * container filed inside the page and drawn as part of it (ADR 0084, ADR 0011). Take it out of
     * the text and the container stayed — a row in the sidebar for something that is on no page, one
     * per paste, for ever. Reported 2026-09-21: *"a pasted image remains in the tree even after I
     * delete it again from the document"*.
     *
     * ## Why an edge, and why here
     *
     * `container_reference` is already the answer to "which pages hold this", and this method runs on
     * the one event that can change it: {@link reconcileReferences} inserting or deleting a row. So
     * the question is asked exactly when it has a new answer, for **whoever** made the edit — an open
     * editor, the agent, a second device, a copy that was offline until a minute ago — rather than
     * only for the one client that happened to be watching. The first version of this asked an editor
     * to report its own removals and to put them back on Ctrl-Z; that editor was the only thing that
     * could collect anything, and the undo window was its own lifetime.
     *
     * **Undo needs nothing.** Ctrl-Z puts the embed back in the text, the settle puts the edge back in
     * the table, and the edge coming back is what brings the row back — here, in the `returned` half.
     * There is no step to replay and nothing that dies with a tab.
     *
     * ## What makes something a part
     *
     * - **An edge that was dropped.** Being a part is something a page's text *did*, not something a
     *   parent implies: a container that never had a reference row never has one dropped, so a
     *   document somebody created under a page from the sidebar is not a candidate here and cannot
     *   become one by being filed where it is.
     * - **Filed inside the page**, through the page's own derived containers and nothing else — a
     *   picture pasted under a heading lives beneath that heading's section (ADR 0011). A picture that
     *   lives in a mail the page quotes belongs to the mail.
     * - **Named by nothing at all.** An embed copied onto a second page makes that page a reader, and
     *   the page something is filed under does not get to delete what another page is drawing. This
     *   runs after the transaction, so the page's own rows are already as the text says.
     * - **Collectable**: a type whose delete can be taken back. Not `derived`, whose existence is
     *   somebody else's decision; not `deletion: "immediate"`, which leaves nothing to restore; and
     *   not one with secrets, because a delete destroys those at once and for good (ADR 0123 §2).
     *
     * ## It is a delete with no subject
     *
     * Nobody pressed anything, so `subject: false`: `deleted_by` stays null, the row is in nobody's
     * trash listing, and the retention sweep collects it on the same clock as everything else. That
     * is the whole of the lifecycle — the part is out of the tree the moment the text lets go of it,
     * restorable for as long as the trash keeps anything, and then gone without anybody being asked
     * about a picture they never filed.
     */
    private async collectParts(document: { id: string; ownerId: string }, moved: ReferenceChanges): Promise<void> {
        for (const containerId of new Set(moved.dropped)) {
            await this.collectPart(document, containerId);
        }
        for (const containerId of new Set(moved.returned)) {
            await this.restorePart(document, containerId);
        }
    }

    /** One dropped edge: the conditions {@link collectParts} lists, and then the trash. */
    private async collectPart(document: { id: string; ownerId: string }, containerId: string): Promise<void> {
        const [target] = await this.db
            .select({ type: containers.type, parentId: containers.parentId, deletedAt: containers.deletedAt })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        if (!target || target.deletedAt !== null || !(await this.collectable(target.type))) {
            return;
        }
        if (!(await this.filedInside(target.parentId, document.id))) {
            return;
        }
        const [reader] = await this.db
            .select({ id: containerReferences.id })
            .from(containerReferences)
            .where(eq(containerReferences.targetContainerId, containerId))
            .limit(1);
        if (reader) {
            return;
        }
        await this.settlePart(
            document,
            containerId,
            () => this.containers.remove(document.ownerId, containerId, { subject: false }),
            "could not collect a part",
            "collected a part its page stopped holding"
        );
    }

    /** One edge that came back: if this page collected it, this page puts it back. */
    private async restorePart(document: { id: string; ownerId: string }, containerId: string): Promise<void> {
        const [target] = await this.db
            .select({
                parentId: containers.parentId,
                deletedAt: containers.deletedAt,
                deletedBy: containers.deletedBy
            })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        // `deleted_by` is the whole test: a row with one was put in the trash by a person, and an
        // embed of it appearing somewhere is not their undo. Only a subjectless delete of something
        // filed inside this very page is one this page made.
        if (!target || target.deletedAt === null || target.deletedBy !== null) {
            return;
        }
        if (!(await this.filedInside(target.parentId, document.id))) {
            return;
        }
        await this.settlePart(
            document,
            containerId,
            () => this.containers.restore(document.ownerId, containerId),
            "could not restore a part",
            "put back a part its page holds again"
        );
    }

    /** Runs one collect or restore of a part, logging `failed` instead of throwing and `done` once it worked. */
    private async settlePart(
        document: { id: string },
        containerId: string,
        act: () => Promise<unknown>,
        failed: string,
        done: string
    ): Promise<void> {
        try {
            await act();
        } catch (error) {
            // Never fatal to a settle: everything else this projection derives is still correct, and
            // a part that could not be collected is a row in the tree rather than a lost document.
            this.log.warn({ err: error, containerId, document: document.id }, failed);
            return;
        }
        this.log.debug({ containerId, document: document.id }, done);
    }

    /** Whether collecting one of these could be taken back. See {@link collectParts}. */
    private async collectable(type: string): Promise<boolean> {
        const descriptor = await this.types.describeType(type).catch((error: unknown) => {
            // Not collectable is the safe answer; a type nobody describes (its plugin gone) is routine.
            this.log.debug({ err: error, type }, "could not describe a part's type; leaving it uncollected");
            return undefined;
        });
        return (
            descriptor !== undefined &&
            !descriptor.derived &&
            descriptor.deletion !== "immediate" &&
            descriptor.secrets.length === 0
        );
    }

    /**
     * Brings the document's `document.section` children into line with its headings (ADR 0011).
     *
     * A section is a container with no content of its own: it names the range of this document that
     * runs from its heading to the next heading at that level or above. What is stored is therefore
     * only its identity and its place — the row, its parent, its order among siblings, and the path
     * that lets a reader find the range again in a freshly parsed outline.
     *
     * ## Why rows are matched rather than replaced
     *
     * Deleting the lot and reinserting would be a page of code shorter and would throw away the only
     * thing that makes a section worth being a container: its id. Every embed of a section, every link
     * to one, every backlink and every open tab points at that id, and a document survives a great
     * many keystroke bursts. So sections are reconciled, in two passes, and the order of the passes is
     * the decision:
     *
     * 1. **By heading text.** A section that kept its name is the same section, wherever it moved to.
     * 2. **By position**, for whatever is left. A section that kept its place is the same section,
     *    whatever it was renamed to.
     *
     * A heading renamed *and* moved in one settle matches neither and is a new row; the old one is
     * deleted, and anything pointing at it breaks. That is written down in ADR 0011 as an accepted
     * loss — it is one keystroke burst, and the alternative is writing ids into the user's markdown.
     */
    private async reconcileSections(
        document: { id: string; rootId: string; ownerId: string },
        source: string
    ): Promise<void> {
        const changed: ContainerChangeEvent[] = [];
        // What this settle wants the tree document to say, gathered as the levels are walked and
        // written once the columns have been: parent-first, each level's live children in the order
        // the text puts them in, and the ids the text no longer has.
        const levels: SectionLevel[] = [];
        const forgotten: string[] = [];
        // What destroying the rows the text no longer has left to say once this commits: the links
        // into them, and the notifications about them (`ContainerService.destroyWithin`).
        const demolitions: Demolition[] = [];
        await this.db.transaction(async (tx) => {
            const removal: Removal = {
                forgotten,
                destroy: async (ids) => {
                    demolitions.push(await this.containers.destroyWithin(tx, ids));
                }
            };
            // Where the containers this document holds are sitting now. An embed is a *reference*,
            // so only what already lives inside this document may be re-homed by it: a table kept in
            // a folder and merely shown here belongs to that folder, and moving it under a heading
            // because somebody embedded it would be this document quietly taking it.
            const inside = await containedByDocument(tx, document.id);
            const placed = new Map<string, number>();
            for (const embed of findEmbeds(source)) {
                // A `link` is a badge and mounts nothing (see `reconcileReferences`), so it says
                // nothing about where its target lives. Only a rendered embed does.
                if (embed.ref.mode !== "embed" || !inside.has(embed.ref.containerId)) {
                    continue;
                }
                if (!placed.has(embed.ref.containerId)) {
                    placed.set(embed.ref.containerId, embed.from);
                }
            }
            // Numbered across the whole document rather than per level, so a row's `index` is a
            // locator anything can resolve with one `documentCodeBlocks` call and no idea of where in
            // the outline it sits.
            const code = documentCodeBlocks(source).map((block, index) => ({ block, index }));
            await reconcileSectionLevel(
                tx,
                document,
                document.id,
                documentSections(source),
                [],
                { from: 0, to: source.length },
                { placed, inside },
                code,
                changed,
                levels,
                removal
            );
        });
        const keys = await this.arrangeSections(document, levels, forgotten);
        // Emitted after the transaction commits, so a sidebar that reacts by re-reading the level
        // cannot read it mid-rewrite and draw a document with half its sections.
        for (const event of [...changed, ...reordered(levels, keys, changed)]) {
            this.containers.emit(event);
        }
        for (const demolition of demolitions) {
            await this.containers.announceDestroyed(demolition);
        }
    }

    /**
     * Says in the tree document what the text decided, and writes back the keys it answers with.
     *
     * A container's placement lives in that document (ADR 0003) and `parent_id`/`sort_key` are the
     * denormalisation of it. Everything above this works in the columns alone, which is invisible to
     * every peer and undone by the next settle of the tree: a reconciler comparing the two has no way
     * of telling a stale node from a correct one, so it believes the node and moves the row back.
     *
     * The keys come back from the document because Loro's fractional indices are not the ones
     * `betweenMany` (projection/section-pairing.ts) produced, and are written here rather than left
     * for `TreeService.reconcile` to find: it would find every child of every level disagreeing, and
     * announce each one as a move.
     *
     * Nothing to say is the ordinary case — a page with no headings, no fenced blocks and no children
     * of its own — and costs no structural write at all.
     *
     * Resolves to the key the document gave each child of each level, which {@link reordered}
     * compares with what the level held before; empty when nothing was arranged.
     */
    private async arrangeSections(
        document: { id: string; rootId: string },
        levels: readonly SectionLevel[],
        forgotten: readonly string[]
    ): Promise<ReadonlyMap<string, string>> {
        const empty = forgotten.length === 0 && levels.every((level) => level.children.length === 0);
        if (this.tree === undefined || empty) {
            return new Map();
        }
        const keys = await this.tree.arrange(document.rootId, levels, forgotten);
        if (keys.size === 0) {
            return keys;
        }
        const values = sql.join(
            [...keys].map(([id, key]) => sql`(${id}::uuid, ${key}::text)`),
            sql`, `
        );
        await this.db.execute(sql`
            update ${containers} as c
            set sort_key = v.sort_key
            from (values ${values}) as v(id, sort_key)
            where c.id = v.id and c.sort_key <> v.sort_key
        `);
        return keys;
    }
}

/**
 * The rows of a settle whose **place among their siblings** changed and nothing else did, as
 * `updated` events — the event that pushes the row, and with it the new sort key (2026-12-14).
 *
 * Open views answer from pushed rows (ADR 0103, ADR 0135), so an embed dragged below the next one,
 * or moved above a heading, left every other sidebar in the old order until it reloaded: the sort
 * key was rewritten in silence, on the reasoning that "the next read of the level gets it right",
 * and there is no next read any more. (A section's `config.path` is its index, so a heading that
 * moves among headings was always announced as a rewrite.)
 *
 * Compared **across the whole pass** rather than at each write, because the projection writes a key
 * of its own inside the transaction and the tree document's replaces it straight after
 * (`arrangeSections`): compared at the write, every settle of every page — one per burst of typing —
 * would announce every child of every level.
 *
 * And by **order**, not by key. A level whose children come back in the order they were in says
 * nothing, even if their keys changed — the document re-keying a level it was not told about, or
 * rows that never had its keys — because every reader already draws that order. A level whose order
 * did change has every row whose key changed announced, so a reader ends with one consistent set of
 * keys for it rather than new keys beside old ones. A row already in `changed` (created, renamed,
 * moved, deleted) is pushed by that event and is not told twice. Each event says it is a `reorder`:
 * a place among siblings is not the row's content, so no `container.changed` workflow trigger fires.
 *
 * `keys` is empty without a tree attached (only the unit suites), and then nothing is announced: the
 * keys the projection wrote are not the ones a running server keeps.
 */
export function reordered(
    levels: readonly SectionLevel[],
    keys: ReadonlyMap<string, string>,
    changed: readonly ContainerChangeEvent[]
): ContainerChangeEvent[] {
    const told = new Set(changed.map((event) => event.containerId));
    const events: ContainerChangeEvent[] = [];
    for (const level of levels) {
        const held = [...level.before.keys()].filter((id) => keys.has(id));
        if (sameOrder(held, level.before, keys)) {
            continue;
        }
        for (const id of held) {
            if (keys.get(id) !== level.before.get(id) && !told.has(id)) {
                told.add(id);
                events.push({ containerId: id, parentId: level.parentId, change: "updated", incidental: "reorder" });
            }
        }
    }
    return events;
}

/** Whether `ids` sort the same by their `before` keys as by their `after` keys (id breaking ties). */
function sameOrder(
    ids: readonly string[],
    before: ReadonlyMap<string, string>,
    after: ReadonlyMap<string, string>
): boolean {
    const by = (keys: ReadonlyMap<string, string>) => (left: string, right: string) => {
        const a = keys.get(left)!;
        const b = keys.get(right)!;
        return a < b ? -1 : a > b ? 1 : left < right ? -1 : left > right ? 1 : 0;
    };
    const was = [...ids].sort(by(before));
    const now = [...ids].sort(by(after));
    return was.every((id, at) => id === now[at]);
}
