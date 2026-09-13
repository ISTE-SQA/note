import type { DocumentSection } from "@note/editor-model";

/**
 * The page outline's arithmetic, apart from anything that draws it.
 *
 * The outline is the **same tree the platform makes containers from** (`documentSections`, ADR 0011),
 * not a second reading of the headings: a lone `#` title at the top is not an entry here for the same
 * reason it is not a section there, and a `###` straight under a `#` is a child of it in both.
 */

export interface OutlineEntry {
    section: DocumentSection;
    /** Nesting depth in the tree, from 0 — not the heading level. */
    depth: number;
    /** Index of the entry this one is nested under. */
    parent: number | undefined;
    /**
     * Stable across edits elsewhere in the document: the titles on the way down, with an ordinal for
     * repeats. An index would move every time a heading is added above, and an entry somebody expanded
     * would collapse under them while they typed.
     */
    key: string;
    hasChildren: boolean;
}

/** The tree, flattened depth first — the order the reader meets the headings in. */
export function outlineEntries(sections: readonly DocumentSection[]): OutlineEntry[] {
    const entries: OutlineEntry[] = [];
    const walk = (nodes: readonly DocumentSection[], depth: number, parent: number | undefined, prefix: string) => {
        const seen = new Map<string, number>();
        for (const section of nodes) {
            const ordinal = seen.get(section.title) ?? 0;
            seen.set(section.title, ordinal + 1);
            const key = `${prefix}/${section.title}#${ordinal}`;
            const index = entries.length;
            entries.push({ section, depth, parent, key, hasChildren: section.children.length > 0 });
            walk(section.children, depth + 1, index, key);
        }
    };
    walk(sections, 0, undefined, "");
    return entries;
}

/** Every entry `index` is nested under, innermost first. */
export function ancestorsOf(entries: readonly OutlineEntry[], index: number): number[] {
    const found: number[] = [];
    for (let parent = entries[index]?.parent; parent !== undefined; parent = entries[parent]?.parent) {
        found.push(parent);
    }
    return found;
}

/**
 * The entry being read: the last heading at or above `line`.
 *
 * `tops` may have holes — a heading the view cannot place — and a hole is skipped rather than ending
 * the search, because one unplaceable heading should not un-highlight everything after it. Undefined
 * above the first heading, where the reader is in the introduction and no entry is honest.
 */
export function activeEntry(tops: readonly (number | undefined)[], line: number): number | undefined {
    let active: number | undefined;
    for (const [index, top] of tops.entries()) {
        if (top !== undefined && top <= line) {
            active = index;
        }
    }
    return active;
}

/** The entries whose every ancestor is expanded, in order. */
export function visibleEntries(entries: readonly OutlineEntry[], expanded: (index: number) => boolean): number[] {
    const visible: number[] = [];
    for (const [index, entry] of entries.entries()) {
        if (entry.parent === undefined || (visible.includes(entry.parent) && expanded(entry.parent))) {
            visible.push(index);
        }
    }
    return visible;
}
