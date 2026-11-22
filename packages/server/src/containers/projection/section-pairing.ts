import { betweenMany } from "@note/container-model";
import { createHash } from "node:crypto";
import type { DocumentCodeBlock, DocumentSection } from "@note/editor-model";
import type { containers } from "../../db/schema.js";

/**
 * Which row of a document's tree stands for which heading or fenced block, and the order of one
 * level — the pure half of the section reconciliation (ADR 0011, ADR 0084).
 *
 * A module of its own because none of it touches the database: it is handed a level's rows and the
 * parsed outline and answers with pairings and keys, which `sections.ts` then writes.
 */

/** The core type one heading of a markdown document becomes (ADR 0011). */
export const sectionType = "document.section";
/** A fenced block of a document, whose text the document itself already carries (ADR 0084). */
export const codeType = "document.code";

/**
 * A short digest of a code block's text, kept in its row so the next settle can recognise it.
 *
 * This is what gives an **unnamed** block an identity worth having. A section is matched by its
 * heading, and most code blocks have no heading to be matched by — so without this every fence would
 * be identified by its position alone, and inserting one at the top of a page would silently hand
 * every id below it to the wrong block, breaking every embed and link that pointed at them.
 *
 * A digest rather than the text: a row that carried a copy of the block would be a second store of
 * the document's own content, to be kept in step with it forever. Sixteen hex characters is far more
 * than enough to tell the fences of one page apart, and a collision costs an identity swap between two
 * identical blocks — which are, by construction, the same text.
 */
export function digestOf(code: string): string {
    return createHash("sha256").update(code).digest("hex").slice(0, 16);
}

/** A child row of one level of a document's tree, as the section reconciliation reads it. */
export type LevelRow = Pick<typeof containers.$inferSelect, "id" | "type" | "title" | "config" | "sortKey">;

/** A fenced block of the document, with its index among all of the document's blocks. */
export interface IndexedCodeBlock {
    block: DocumentCodeBlock;
    index: number;
}

/** One position in a level's order: a wanted section, an embedded container, or a fenced block. */
export interface LevelSlot {
    at: number;
    section?: number;
    embed?: string;
    code?: number;
}

/** The key and the position in the level that each section and each fenced block was given. */
export interface SlotKeys {
    keyOfSection: Map<number, string>;
    keyOfCode: Map<number, string>;
    atOfSection: Map<number, number>;
    atOfCode: Map<number, number>;
}

/** Whether a text offset falls inside a level's range but outside every one of its wanted sections. */
export function directlyUnder(
    at: number,
    range: { from: number; to: number },
    wanted: readonly DocumentSection[]
): boolean {
    return at >= range.from && at < range.to && !wanted.some((section) => at >= section.from && at < section.to);
}

/**
 * Pairs each wanted section of a level with the row that already stands for it, by name and then by
 * position, so a section keeps its id through a move or through a rename.
 */
export function pairSections(
    wanted: readonly DocumentSection[],
    existing: readonly LevelRow[]
): { paired: Map<number, LevelRow>; taken: Set<string> } {
    const paired = new Map<number, LevelRow>();
    const taken = new Set<string>();

    // Pass one: by name, so a section that was moved keeps its id.
    for (const [index, section] of wanted.entries()) {
        const match = existing.find((row) => !taken.has(row.id) && row.title === section.title);
        if (match) {
            paired.set(index, match);
            taken.add(match.id);
        }
    }
    // Pass two: by position, so a section that was renamed keeps its id. The unpaired rows are
    // walked in their own order against the unpaired slots in theirs, which is what makes a
    // rename in place a rename rather than a delete and an insert.
    const spare = existing.filter((row) => !taken.has(row.id));
    for (const [index] of wanted.entries()) {
        if (paired.has(index)) {
            continue;
        }
        const match = spare.shift();
        if (match) {
            paired.set(index, match);
            taken.add(match.id);
        }
    }
    return { paired, taken };
}

/** Pairs a level's fenced blocks with its code rows: by name, then by digest, then by position. */
export function pairCodeBlocks(
    mineCode: readonly IndexedCodeBlock[],
    existingCode: readonly LevelRow[]
): { pairedCode: Map<number, LevelRow>; takenCode: Set<string> } {
    const pairedCode = new Map<number, LevelRow>();
    const takenCode = new Set<string>();
    const claim = (slot: number, match: LevelRow | undefined): void => {
        if (match) {
            pairedCode.set(slot, match);
            takenCode.add(match.id);
        }
    };
    const digests = new Map(existingCode.map((row) => [row.id, (row.config as { hash?: string } | null)?.hash ?? ""]));
    for (const [slot, { block }] of mineCode.entries()) {
        claim(
            slot,
            existingCode.find((row) => !takenCode.has(row.id) && block.name !== "" && row.title === block.name)
        );
    }
    for (const [slot, { block }] of mineCode.entries()) {
        if (pairedCode.has(slot)) {
            continue;
        }
        const hash = digestOf(block.code);
        claim(
            slot,
            existingCode.find((row) => !takenCode.has(row.id) && digests.get(row.id) === hash)
        );
    }
    const spareCode = existingCode.filter((row) => !takenCode.has(row.id));
    for (const [slot] of mineCode.entries()) {
        if (pairedCode.has(slot)) {
            continue;
        }
        claim(slot, spareCode.shift());
    }
    return { pairedCode, takenCode };
}

/**
 * The order of one level — its sections, embeds and fenced blocks by where the text puts them, then
 * the strays — and a fresh key for every position in it.
 */
export function orderLevel(
    wanted: readonly DocumentSection[],
    mine: readonly (readonly [string, number])[],
    mineCode: readonly IndexedCodeBlock[],
    children: readonly LevelRow[],
    placed: ReadonlyMap<string, number>
): { slots: LevelSlot[]; strays: LevelRow[]; keys: string[] } {
    // One order for the whole level, and it is the document's own: a heading and an embedded
    // table are siblings in the tree, so which of them comes first is decided by which of them
    // comes first on the page. Ordering sections among themselves and leaving everything else on
    // whatever key it was created with is what put a table above the heading it sits under.
    const slots: LevelSlot[] = [
        ...wanted.map((section, index) => ({ at: section.from, section: index })),
        ...mine.map(([id, at]) => ({ at, embed: id })),
        ...mineCode.map(({ block }, slot) => ({ at: block.from, code: slot }))
    ].sort((left, right) => left.at - right.at);

    // A child that the text does not mention — a table whose embed was deleted, a mail
    // attachment — sorts after the things it does. The document has nothing to say about where
    // it goes, but it must not share a key with something the document placed.
    const strays = children.filter((row) => row.type !== sectionType && row.type !== codeType && !placed.has(row.id));

    // Keys for the whole level at once: the order is the document's, so it is rewritten wholesale
    // rather than nudged, and no two children can end up sharing a key.
    const total = slots.length + strays.length;
    const keys = total > 0 ? betweenMany(null, null, total) : [];
    return { slots, strays, keys };
}

/** Reads off the key and position each section and fenced block of a level was given. */
export function assignSlotKeys(slots: readonly LevelSlot[], keys: readonly string[]): SlotKeys {
    const keyOfSection = new Map<number, string>();
    const keyOfCode = new Map<number, string>();
    // The same order, for the document: where a child sits among its siblings is the one thing
    // both stores have to agree about, so it is worked out once and told to both.
    const atOfSection = new Map<number, number>();
    const atOfCode = new Map<number, number>();
    for (const [position, slot] of slots.entries()) {
        if (slot.section !== undefined) {
            keyOfSection.set(slot.section, keys[position]!);
            atOfSection.set(slot.section, position);
        } else if (slot.code !== undefined) {
            keyOfCode.set(slot.code, keys[position]!);
            atOfCode.set(slot.code, position);
        }
    }
    return { keyOfSection, keyOfCode, atOfSection, atOfCode };
}
