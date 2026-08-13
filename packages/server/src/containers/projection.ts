import { deriveTitle, findEmbeds, toPlainText, type EmbedMode } from "@note/editor-model";
import { eq, inArray, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Actor } from "../auth/principal.js";
import type { CrdtService } from "../crdt/service.js";
import type { Database } from "../db/index.js";
import { containerReferences, containers } from "../db/schema.js";
import type { Logger } from "../logger.js";
import type { AclService } from "./acl.js";
import type { ContainerTypeRegistry } from "./registry.js";
import type { ContainerService } from "./service.js";

/**
 * What the server derives from a container's CRDT document without a browser in the loop (Note.md D2):
 * the denormalised title, the `container_reference` mirror (§3.3) and the §5 text projection.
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

/** The CRDT layout this projection understands. */
const markdownSchema = "document@1";
/** The Loro text container holding a document's markdown source. */
const contentContainer = "content";
/**
 * The placeholder a new document is created with. Together with the empty string it is the complete
 * set of titles the server considers unclaimed — see {@link DocumentProjection.applyDerivedTitle}.
 */
const untitled = "Untitled";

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
     * Whether this type's content is markdown the platform can read. An unknown type — a plugin
     * uninstalled since the container was made — answers no rather than throwing: the projection is
     * best-effort by construction, and its callers are background jobs.
     */
    private async isMarkdown(type: string): Promise<boolean> {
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
     * The §5 text projection, answered from the server's own copy of the CRDT. Goes through the one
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

    /** Recomputes everything derived from one document. Safe to run again at any time. */
    async project(containerId: string): Promise<void> {
        const [row] = await this.db
            .select({
                id: containers.id,
                type: containers.type,
                title: containers.title,
                parentId: containers.parentId
            })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);

        if (!row || !(await this.isMarkdown(row.type))) {
            return;
        }

        const source = await this.source(containerId);
        await this.applyDerivedTitle(row, source);
        await this.reconcileReferences(containerId, source);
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
     * Brings `container_reference` into line with the embeds in the source (§3.3). Reconciled rather
     * than replaced: the rows carry ids and a `createdAt`, and deleting and reinserting an unchanged
     * edge would make every backlink look newly created on every keystroke burst.
     */
    private async reconcileReferences(sourceContainerId: string, source: string): Promise<void> {
        // One row per target: the mirror answers "does this container reference that one", and a
        // document that embeds the same container twice references it once. The first occurrence
        // decides the mode, which is also the one a reader meets first.
        const wanted = new Map<string, EmbedMode>();
        for (const embed of findEmbeds(source)) {
            if (!wanted.has(embed.ref.containerId)) {
                wanted.set(embed.ref.containerId, embed.ref.mode);
            }
        }

        await this.db.transaction(async (tx) => {
            const existing = await tx
                .select({
                    id: containerReferences.id,
                    targetContainerId: containerReferences.targetContainerId,
                    mode: containerReferences.mode
                })
                .from(containerReferences)
                .where(eq(containerReferences.sourceContainerId, sourceContainerId));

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

            const stale = existing.filter((row) => !live.has(row.targetContainerId));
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
            }
        });
    }
}
