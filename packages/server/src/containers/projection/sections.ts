import { codeBlockTitle, type DocumentSection } from "@note/editor-model";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Database } from "../../db/index.js";
import { containers } from "../../db/schema.js";
import type { ContainerChangeEvent } from "../service.js";
import {
    assignSlotKeys,
    codeType,
    digestOf,
    directlyUnder,
    orderLevel,
    pairCodeBlocks,
    pairSections,
    sectionType,
    type IndexedCodeBlock,
    type LevelRow,
    type LevelSlot,
    type SlotKeys
} from "./section-pairing.js";

/**
 * The writes of the section reconciliation: one level of a document's tree at a time, inside the
 * projection's transaction, brought into line with the headings, embeds and fenced blocks the text
 * puts there (ADR 0011, ADR 0084).
 *
 * A module of its own because it is one recursion over one transaction handle, and nothing in it
 * needs the projection's services: what it decides is in `section-pairing.ts`, and what it leaves for
 * the tree document is gathered into the {@link SectionLevel}s its caller hands on.
 */

/** The transaction handle Drizzle hands a callback — spelled out so the recursion below can take one. */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * One level of a document's outline as the tree document should hold it: a parent and its live
 * children, in the order the text puts them in. Filled as the level is reconciled and handed to
 * `TreeService.arrange` (tree.ts) once the columns are written.
 */
export interface SectionLevel {
    parentId: string;
    children: string[];
    /**
     * The sort key every live child of the level carried **before** this pass, by id. What the
     * projection compares the keys the tree document answers with against, to announce a row whose
     * place among its siblings changed and nothing else did (see `DocumentProjection.reordered`).
     */
    before: ReadonlyMap<string, string>;
}

/**
 * The containers a document embeds: where in the text each is written (`placed`), and where in the
 * tree each sits now (`inside`).
 */
interface EmbeddedPlacement {
    placed: ReadonlyMap<string, number>;
    inside: ReadonlyMap<string, { parentId: string; sortKey: string }>;
}

/**
 * What the reconciliation does with the rows the text no longer has. Each is detached from the tree
 * document after the commit (`forgotten`, handed to `TreeService.arrange`) and destroyed inside this
 * transaction by `destroy` — `ContainerService.destroyWithin`, so a section typed away takes its
 * links, blob references and notifications the way any other destroyed container does, and its
 * caller announces what went once the transaction has committed.
 */
export interface Removal {
    forgotten: string[];
    destroy: (ids: readonly string[]) => Promise<void>;
}

/** What every write to one level of the reconciliation shares. */
interface LevelWrite {
    tx: Transaction;
    document: { id: string; rootId: string; ownerId: string };
    parentId: string;
    level: SectionLevel;
    changed: ContainerChangeEvent[];
    removal: Removal;
}

/** The live children of one level of a document, every type, in sort-key order. */
async function levelRows(tx: Transaction, parentId: string): Promise<LevelRow[]> {
    return tx
        .select({
            id: containers.id,
            type: containers.type,
            title: containers.title,
            config: containers.config,
            sortKey: containers.sortKey
        })
        .from(containers)
        .where(and(eq(containers.parentId, parentId), isNull(containers.deletedAt)))
        .orderBy(containers.sortKey, containers.id);
}

/**
 * Reconciles one level of a document's tree under `parentId` — its sections, its fenced blocks and
 * the containers embedded directly under it — with what the text in `range` says, then recurses into
 * each wanted section. Writes through `tx` only; the events go to `changed`, the level's order to
 * `levels` and the rows that are gone to `removal`, all for the caller to act on after the commit.
 */
export async function reconcileSectionLevel(
    tx: Transaction,
    document: { id: string; rootId: string; ownerId: string },
    parentId: string,
    wanted: readonly DocumentSection[],
    path: readonly number[],
    range: { from: number; to: number },
    embedded: EmbeddedPlacement,
    code: readonly IndexedCodeBlock[],
    changed: ContainerChangeEvent[],
    levels: SectionLevel[],
    removal: Removal
): Promise<void> {
    // The whole level, not only its sections: the embedded containers written under this heading
    // are siblings of the subsections, and ordering the two independently is what let a table and
    // a section end up claiming the same sort key.
    const children = await levelRows(tx, parentId);
    const existing = children.filter((row) => row.type === sectionType);
    const existingCode = children.filter((row) => row.type === codeType);

    const { paired, taken } = pairSections(wanted, existing);

    /*
     * The fenced blocks written *directly* under this level, paired with the rows that already
     * stand for them — three passes, most telling first (ADR 0084).
     *
     * 1. **By name**, when the fence gave one, so a named block that moved keeps its id.
     * 2. **By digest**, so an unnamed block that moved keeps its id — which is the common case,
     *    and the one sections have no answer for.
     * 3. **By position** among what is left, so a block that was *edited* keeps its id.
     *
     * A block edited and moved in one settle matches none of them and becomes a new row, the same
     * accepted loss ADR 0011 records for a heading renamed and moved at once.
     */
    const mineCode = code.filter(({ block }) => directlyUnder(block.from, range, wanted));
    const { pairedCode, takenCode } = pairCodeBlocks(mineCode, existingCode);

    // The embeds written *directly* under this level: inside its range, but not inside one of its
    // subsections, which claims its own when it recurses.
    const mine = [...embedded.placed]
        .filter(([, at]) => directlyUnder(at, range, wanted))
        .sort((left, right) => left[1] - right[1]);

    const { slots, strays, keys } = orderLevel(wanted, mine, mineCode, children, embedded.placed);
    const slotKeys = assignSlotKeys(slots, keys);
    const level: SectionLevel = {
        parentId,
        children: [],
        before: new Map(children.map((row) => [row.id, row.sortKey]))
    };
    levels.push(level);
    const write: LevelWrite = { tx, document, parentId, level, changed, removal };
    await placeEmbedsAndStrays(write, slots, strays, keys, embedded.inside);

    // The fenced blocks of this level, written before the sections so that the recursion below
    // does not read a level this one has not finished.
    await writeCodeBlocks(write, mineCode, pairedCode, slotKeys);
    await deleteDeadCode(write, existingCode, takenCode);

    await reconcileWantedSections(write, wanted, paired, path, slotKeys, embedded, code, levels);

    // Whatever nothing matched is a heading that is gone from the document.
    const dead = existing.filter((row) => !taken.has(row.id));
    if (dead.length > 0) {
        await removeSections(
            write,
            dead.map((row) => row.id)
        );
    }
}

/**
 * Writes the embedded containers of one level onto the keys the document's order gave them —
 * moving any written under a different heading than holds it — and then the strays after them.
 */
async function placeEmbedsAndStrays(
    write: LevelWrite,
    slots: readonly LevelSlot[],
    strays: readonly LevelRow[],
    keys: readonly string[],
    inside: EmbeddedPlacement["inside"]
): Promise<void> {
    const { tx, parentId, level, changed } = write;
    for (const [position, slot] of slots.entries()) {
        if (slot.section !== undefined || slot.code !== undefined) {
            continue;
        }
        level.children[position] = slot.embed!;
        const current = inside.get(slot.embed!)!;
        const key = keys[position]!;
        if (current.parentId !== parentId) {
            // The section it is written under is the section that holds it (ADR 0011).
            await tx
                .update(containers)
                .set({ parentId, sortKey: key, updatedAt: new Date() })
                .where(eq(containers.id, slot.embed!));
            changed.push({ containerId: slot.embed!, parentId, change: "moved" });
        } else if (current.sortKey !== key) {
            await tx.update(containers).set({ sortKey: key }).where(eq(containers.id, slot.embed!));
        }
    }
    for (const [index, row] of strays.entries()) {
        const key = keys[slots.length + index]!;
        level.children[slots.length + index] = row.id;
        if (row.sortKey !== key) {
            await tx.update(containers).set({ sortKey: key }).where(eq(containers.id, row.id));
        }
    }
}

/** Updates the code-block rows that were paired with a fence and inserts one for each fence that was not. */
async function writeCodeBlocks(
    write: LevelWrite,
    mineCode: readonly IndexedCodeBlock[],
    pairedCode: ReadonlyMap<number, LevelRow>,
    slotKeys: SlotKeys
): Promise<void> {
    const { tx, level } = write;
    for (const [slot, { block, index }] of mineCode.entries()) {
        const match = pairedCode.get(slot);
        const title = codeBlockTitle(block);
        const config = { index, hash: digestOf(block.code) };
        const key = slotKeys.keyOfCode.get(slot)!;

        if (match) {
            level.children[slotKeys.atOfCode.get(slot)!] = match.id;
            const current = match.config as { index?: number; hash?: string } | null;
            if (match.title !== title || current?.index !== config.index || current?.hash !== config.hash) {
                await rewriteDerivedRow(write, match.id, title, config, key);
            } else if (match.sortKey !== key) {
                await tx.update(containers).set({ sortKey: key }).where(eq(containers.id, match.id));
            }
            continue;
        }

        const id = uuidv7();
        level.children[slotKeys.atOfCode.get(slot)!] = id;
        // The document's owner, for the reason a section takes it: the block is part of
        // somebody's page and the ACL that governs it is the page's.
        await insertDerivedRow(write, { id, type: codeType, icon: "code", title, config }, key);
    }
}

/** Deletes the code-block rows of a level that no fence was paired with. */
async function deleteDeadCode(
    write: LevelWrite,
    existingCode: readonly LevelRow[],
    takenCode: ReadonlySet<string>
): Promise<void> {
    const { parentId, changed, removal } = write;
    // Whatever nothing matched is a fence that is gone. Deleted outright rather than trashed, and
    // with no subtree to walk: a code block holds characters, so it can have no children.
    const deadCode = existingCode.filter((row) => !takenCode.has(row.id));
    if (deadCode.length > 0) {
        removal.forgotten.push(...deadCode.map((row) => row.id));
        await removal.destroy(deadCode.map((row) => row.id));
        for (const row of deadCode) {
            changed.push({ containerId: row.id, parentId, change: "deleted" });
        }
    }
}

/**
 * Updates or inserts the row of each wanted section of a level, in order, and recurses into it
 * before moving on to the next.
 */
async function reconcileWantedSections(
    write: LevelWrite,
    wanted: readonly DocumentSection[],
    paired: ReadonlyMap<number, LevelRow>,
    path: readonly number[],
    slotKeys: SlotKeys,
    embedded: EmbeddedPlacement,
    code: readonly IndexedCodeBlock[],
    levels: SectionLevel[]
): Promise<void> {
    const { tx, document, level, changed, removal } = write;
    for (const [index, section] of wanted.entries()) {
        const childPath = [...path, index];
        const match = paired.get(index);
        const config = { path: childPath };
        const key = slotKeys.keyOfSection.get(index)!;

        if (match) {
            await updateSectionRow(write, match, section.title, config, key);
        }

        const id = match?.id ?? uuidv7();
        level.children[slotKeys.atOfSection.get(index)!] = id;
        if (!match) {
            await insertDerivedRow(
                write,
                { id, type: sectionType, icon: "heading", title: section.title, config },
                key
            );
        }

        await reconcileSectionLevel(
            tx,
            document,
            id,
            section.children,
            childPath,
            { from: section.from, to: section.to },
            embedded,
            code,
            changed,
            levels,
            removal
        );
    }
}

/** Rewrites a matched section row: title and path when either changed (announced), else only its key. */
async function updateSectionRow(
    write: LevelWrite,
    match: LevelRow,
    title: string,
    config: { path: number[] },
    key: string
): Promise<void> {
    const current = match.config as { path?: number[] } | null;
    if (match.title !== title || current?.path?.join() !== config.path.join()) {
        await rewriteDerivedRow(write, match.id, title, config, key);
    } else {
        // Order alone can still have moved. Not announced here: this key is the projection's own
        // and is replaced by the tree document's straight after the commit, so the projection
        // compares before and after once that has happened (`DocumentProjection.reordered`).
        await write.tx.update(containers).set({ sortKey: key }).where(eq(containers.id, match.id));
    }
}

/** Rewrites a section or code-block row's title, config and key, and announces the update. */
async function rewriteDerivedRow(
    write: LevelWrite,
    id: string,
    title: string,
    config: Record<string, unknown>,
    key: string
): Promise<void> {
    const { tx, parentId, changed } = write;
    await tx
        .update(containers)
        .set({ title, config, sortKey: key, updatedAt: new Date() })
        .where(eq(containers.id, id));
    changed.push({ containerId: id, parentId, change: "updated" });
}

/** Inserts a section or code-block row under this level, owned by the document's owner, and announces it. */
async function insertDerivedRow(
    write: LevelWrite,
    row: { id: string; type: string; icon: string; title: string; config: Record<string, unknown> },
    key: string
): Promise<void> {
    const { tx, document, parentId, changed } = write;
    await tx.insert(containers).values({
        id: row.id,
        type: row.type,
        pluginId: "note.core",
        parentId,
        rootId: document.rootId,
        sortKey: key,
        title: row.title,
        icon: row.icon,
        // The document's owner, not a system account: a section is part of somebody's
        // page, and the ACL that governs it is the one it inherits from that page.
        ownerId: document.ownerId,
        config: row.config
    });
    changed.push({ containerId: row.id, parentId, change: "created" });
}

/**
 * Every container this document holds — its own children and the children of its sections — and
 * where each one sits now.
 *
 * The walk descends through **sections only**. A section is the one child whose contents are
 * still this page; a document embedded in this one has children of its own and they are its
 * business, not this projection's.
 *
 * This is the guard that keeps an embed a reference. Being embedded here is what decides *where
 * inside this document* a container sits, and never whether it belongs to this document at all —
 * so a row that is not in this set is left exactly where it is, however many pages show it.
 */
export async function containedByDocument(
    tx: Transaction,
    documentId: string
): Promise<Map<string, { parentId: string; sortKey: string }>> {
    const rows = await tx.execute<{ id: string; parent_id: string; sort_key: string }>(sql`
        WITH RECURSIVE level(id) AS (
            SELECT ${documentId}::uuid
            UNION ALL
            SELECT child.id
            FROM ${containers} child
            JOIN level ON child.parent_id = level.id
            WHERE child.type = ${sectionType} AND child.deleted_at IS NULL
        )
        SELECT child.id, child.parent_id, child.sort_key
        FROM ${containers} child
        JOIN level ON child.parent_id = level.id
        WHERE child.deleted_at IS NULL AND child.type NOT IN (${sectionType}, ${codeType})
    `);
    return new Map(rows.map((row) => [row.id, { parentId: row.parent_id, sortKey: row.sort_key }]));
}

/**
 * Deletes sections whose headings are gone, along with the sections under them.
 *
 * Hard deleted rather than trashed: a section is not a thing a person put anywhere, so a person
 * cannot want it back, and a trash filling up with headings somebody rewrote is noise.
 *
 * **The subtree is walked explicitly.** `container.parent_id` carries no foreign key — it is
 * denormalised from the tree CRDT, which is what makes a move one row update — so nothing cascades
 * and a child of a deleted row would simply be left pointing at an id that no longer exists,
 * invisible in the tree and undeletable through it.
 *
 * Anything under a dead section that is **not** a section is *rescued*, not deleted. A section may
 * hold anything a document holds, so a table or an uploaded file can be sitting under a heading;
 * deleting the heading is an edit to the prose, and losing a table because a line of markdown
 * changed would be the worst kind of data loss — silent, and caused by something unrelated. It is
 * reparented to where the dead section was, which is where it would have been had the heading
 * never existed.
 */
async function removeSections(write: LevelWrite, ids: readonly string[]): Promise<void> {
    const { tx, parentId: rescueTo, changed, level, removal } = write;
    const doomed: { id: string; parentId: string | null }[] = [];
    let frontier = [...ids];

    while (frontier.length > 0) {
        const children = await tx
            .select({ id: containers.id, type: containers.type, parentId: containers.parentId })
            .from(containers)
            .where(inArray(containers.parentId, frontier));

        for (const id of frontier) {
            doomed.push({ id, parentId: null });
        }
        // Only sections keep descending. Everything else is somebody's content and comes out.
        const rescued = children.filter((row) => row.type !== sectionType);
        if (rescued.length > 0) {
            await tx
                .update(containers)
                .set({ parentId: rescueTo, updatedAt: new Date() })
                .where(
                    inArray(
                        containers.id,
                        rescued.map((row) => row.id)
                    )
                );
            for (const row of rescued) {
                changed.push({ containerId: row.id, parentId: rescueTo, change: "moved" });
                // After everything the text placed: the document has nothing left to say about
                // where it goes, and the heading that did is gone.
                level.children.push(row.id);
            }
        }
        frontier = children.filter((row) => row.type === sectionType).map((row) => row.id);
    }

    removal.forgotten.push(...doomed.map((row) => row.id));
    await removal.destroy(doomed.map((row) => row.id));
    for (const row of doomed) {
        changed.push({ containerId: row.id, parentId: rescueTo, change: "deleted" });
    }
}
