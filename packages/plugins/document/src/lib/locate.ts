import { documentCodeBlocks, documentSections, findEmbeds, type DocumentSection } from "@note/editor-model";
import type { RevealTarget } from "@note/plugin-api";

/**
 * **Where in this document's source another container is** (ADR 0028, ADR 0084).
 *
 * A document captures its subtree, so opening a section, a code block, a table or an embedded page
 * opens the **document** and hands it the thing that was asked for. This is the half that then has to
 * find it: a block is a *range of the markdown* rather than bytes of its own, so "go to it" means
 * finding that range in the source the editor is showing.
 *
 * Three kinds of block, and they are located three different ways because they are identified three
 * different ways — which is the same split `SectionView` and `CodeView` already make:
 *
 * - an **embed** names its container in the source, so `findEmbeds` answers with no fetch at all;
 * - a **section** stores an index `path` into the outline (ADR 0011);
 * - a **code block** stores an `index` into the fences (ADR 0084).
 *
 * The last two need the container's `config`, which a reveal target does not carry, so they cost one
 * request — on a click, once, and only when the cheap answer missed.
 */

/** A range of the document's markdown source. */
export interface SourceSpan {
    from: number;
    to: number;
}

/** What {@link locateInSource} needs of the platform: one container, by id. */
export interface ContainerLookup {
    get(id: string): Promise<{ type: string; config?: unknown } | undefined>;
}

/**
 * The range this document should scroll to for `target`, or nothing.
 *
 * **Innermost first.** A table inside a section is inside the section's range *and* has an embed line
 * of its own, and the second is where the reader was pointing. So the ancestry is walked from the
 * target outwards and the first thing this document can find wins — which also means a target this
 * document cannot place (a child of an embedded page it does not itself embed) still lands on
 * something honest: the nearest ancestor that is written down here.
 *
 * Everything at or above the document is skipped. `path` is root-first and includes this document
 * when the target is beneath it; a target that is not beneath it at all locates nothing, which is the
 * correct answer and the reason this is not simply "walk the whole path".
 */
export async function locateInSource(
    source: string,
    documentId: string,
    target: RevealTarget,
    containers: ContainerLookup
): Promise<SourceSpan | undefined> {
    const chain = [...(target.path ?? []), { id: target.containerId, type: target.type }];
    const below = chain.findIndex((entry) => entry.id === documentId) + 1;
    if (below === 0) {
        return undefined;
    }
    // The embeds are parsed once for the whole walk: a document with forty of them is one parse, not
    // one per level of the ancestry.
    const embeds = findEmbeds(source);
    for (let index = chain.length - 1; index >= below; index -= 1) {
        const entry = chain[index]!;
        const embed = embeds.find((found) => found.ref.containerId === entry.id);
        if (embed) {
            return { from: embed.from, to: embed.to };
        }
        if (entry.type === "document.section" || entry.type === "document.code") {
            const span = await derivedSpan(source, entry, containers);
            if (span) {
                return span;
            }
        }
    }
    return undefined;
}

/**
 * A section or a code block, placed by the coordinate its row stores.
 *
 * Both store a **position in the outline** rather than offsets, and for the reason the projection
 * stores one and not the other: an offset is invalid the moment anybody types above it, while a path
 * survives every edit that does not restructure the document. So the source is re-parsed here and the
 * coordinate is applied to what comes out, exactly as the two core views do.
 */
async function derivedSpan(
    source: string,
    entry: { id: string; type: string },
    containers: ContainerLookup
): Promise<SourceSpan | undefined> {
    const container = await containers.get(entry.id).catch(() => undefined);
    const config = container?.config as { path?: unknown; index?: unknown } | null | undefined;
    if (entry.type === "document.code") {
        const index = config?.index;
        if (typeof index !== "number") {
            return undefined;
        }
        const block = documentCodeBlocks(source)[index];
        return block ? { from: block.from, to: block.to } : undefined;
    }
    const path = Array.isArray(config?.path) ? (config.path as number[]) : undefined;
    if (!path || path.length === 0) {
        return undefined;
    }
    let sections: DocumentSection[] = documentSections(source);
    let found: DocumentSection | undefined;
    for (const step of path) {
        found = sections[step];
        if (!found) {
            return undefined;
        }
        sections = found.children;
    }
    return found ? { from: found.from, to: found.to } : undefined;
}
