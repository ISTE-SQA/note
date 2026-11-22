import type { AccountStorage } from "@note/protocol";
import type { LocalStorageReport } from "@/lib/offline";

/**
 * The shape both halves of Settings → Storage are drawn from (ADR 0163), and the colour rule.
 *
 * Kept out of the component so the rule can be tested: **a colour belongs to a type, not to a rank**.
 * The server's ranking assigns the slots, and the local chart reuses that assignment, so "Document"
 * is the same blue in both — even when it is the largest thing on the server and the third largest on
 * this machine. A chart that re-coloured by its own ranking would put two different types in the same
 * colour one inch apart.
 */

/** One type's share, as both the server and the offline copy report it. */
type TypeUsage = { type: string; containers: number; documentBytes: number; fileBytes: number };

export interface StorageSegment {
    key: string;
    label: string;
    /** Set when the segment is a container type, which is what gets a colour and an icon. */
    type?: string;
    containers?: number;
    documentBytes: number;
    fileBytes: number;
}

/**
 * How many types get a colour of their own. The validated categorical palette has eight slots, and the
 * ninth type is never a generated hue: it folds into one neutral "everything else".
 */
export const paletteSlots = 8;

/** The key of the folded segment in the bar. */
export const restKey = "rest";

/** A segment's size on the bar: document bytes plus file bytes. */
export const totalOf = (segment: Pick<StorageSegment, "documentBytes" | "fileBytes">): number =>
    segment.documentBytes + segment.fileBytes;

/** The first {@link paletteSlots} types, in the order given, to slots 0…n. */
export function slotsFor(rankedTypes: readonly string[]): Map<string, number> {
    const slots = new Map<string, number>();
    for (const type of rankedTypes) {
        if (slots.size >= paletteSlots) {
            break;
        }
        if (!slots.has(type)) {
            slots.set(type, slots.size);
        }
    }
    return slots;
}

/**
 * What the bar draws: the coloured types in slot order — the order the palette was validated in, so
 * neighbours stay distinguishable — then one neutral segment for everything else. Empty segments are
 * dropped; a zero-width mark is a gap that means nothing.
 */
export function barSegments(
    segments: readonly StorageSegment[],
    slots: ReadonlyMap<string, number>
): (StorageSegment & { slot?: number })[] {
    const coloured = segments
        .filter((segment) => segment.type !== undefined && slots.has(segment.type) && totalOf(segment) > 0)
        .map((segment) => ({ ...segment, slot: slots.get(segment.type!)! }))
        .sort((a, b) => a.slot - b.slot);
    const rest = segments.filter((segment) => !(segment.type !== undefined && slots.has(segment.type)));
    const restBytes = rest.reduce((sum, segment) => sum + totalOf(segment), 0);
    if (restBytes === 0) {
        return coloured;
    }
    return [
        ...coloured,
        {
            key: restKey,
            label: "Everything else",
            documentBytes: rest.reduce((sum, segment) => sum + segment.documentBytes, 0),
            fileBytes: rest.reduce((sum, segment) => sum + segment.fileBytes, 0)
        }
    ];
}

/** What one type takes, as a segment keyed and labelled by its type. */
function typeSegment(usage: TypeUsage, label: (type: string) => string): StorageSegment {
    return {
        key: `type:${usage.type}`,
        label: label(usage.type),
        type: usage.type,
        containers: usage.containers,
        documentBytes: usage.documentBytes,
        fileBytes: usage.fileBytes
    };
}

/** The server's answer as segments: a type each, then the trash, which is still stored. */
export function serverSegments(storage: AccountStorage, label: (type: string) => string): StorageSegment[] {
    const segments: StorageSegment[] = storage.types.map((usage) => typeSegment(usage, label));
    if (storage.trash.containers > 0 || totalOf(storage.trash) > 0) {
        segments.push({ key: "trash", label: "In the trash", ...storage.trash });
    }
    return segments;
}

/**
 * The app's answer as segments: a type each, then the three things that are not a type — so that the
 * parts add up to the total the offline copy reports, rather than to something slightly less.
 */
export function localSegments(report: LocalStorageReport, label: (type: string) => string): StorageSegment[] {
    const segments: StorageSegment[] = report.types.map((usage) => typeSegment(usage, label));
    if (totalOf(report.unplaced) > 0) {
        segments.push({ key: "unplaced", label: "Not yet in this machine's index", ...report.unplaced });
    }
    if (report.code.bytes > 0) {
        segments.push({ key: "code", label: "Plugin code", documentBytes: report.code.bytes, fileBytes: 0 });
    }
    if (report.other.bytes > 0) {
        segments.push({
            key: "other",
            label: "Listings and settings",
            documentBytes: report.other.bytes,
            fileBytes: 0
        });
    }
    return segments;
}
