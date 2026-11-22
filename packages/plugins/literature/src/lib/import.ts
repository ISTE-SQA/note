import { parseSources, readSource, sourceConfig, type SourceFields } from "./model.js";
import { everyChild, type CapabilityHandle, type ContainerContext } from "@note/plugin-api";

/**
 * BibTeX becoming containers — the one path every way in shares (§7.10).
 *
 * The capability `literature.fromBibtex` runs {@link createFromBibtex}; the import box and a library
 * that has a `.bib` file dropped on it both call that capability through {@link importBibtexFiles}. So
 * a file dragged from the desktop, the same file pasted and the same file handed over by the agent make
 * the same containers and skip the same duplicates.
 */

export interface ImportedSource {
    title: string;
    source: SourceFields;
}

/** A DOI as it is compared, not as it is shown: the resolver and the `doi:` prefix are spelling. */
function doiOf(source: SourceFields): string {
    return (source.fields.doi ?? "")
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\/(dx\.)?doi\.org\//, "")
        .replace(/^doi:\s*/, "");
}

/**
 * The entries that are not already on the shelf, and how many were.
 *
 * **A citation key or a DOI is an identity**, and a title is not. A key is what `\cite` names, so two
 * sources under one key in one bibliography cannot both be cited — one of them is a duplicate whatever
 * its fields say; a DOI names exactly one paper. Two papers called "Introduction" are two papers.
 *
 * Checked against the file itself as well as the shelf, because a `.bib` exported twice into one file
 * — or two files dropped at once — carries the same entry twice, and importing both makes a list with
 * a twin in it that nobody asked for.
 */
export function withoutDuplicates(
    incoming: readonly ImportedSource[],
    existing: readonly SourceFields[]
): { fresh: ImportedSource[]; duplicates: number } {
    const keys = new Set<string>();
    const dois = new Set<string>();
    const remember = (source: SourceFields): void => {
        if (source.citationKey.trim()) {
            keys.add(source.citationKey.trim().toLowerCase());
        }
        const doi = doiOf(source);
        if (doi) {
            dois.add(doi);
        }
    };
    existing.forEach(remember);

    const fresh: ImportedSource[] = [];
    let duplicates = 0;
    for (const entry of incoming) {
        const key = entry.source.citationKey.trim().toLowerCase();
        const doi = doiOf(entry.source);
        if ((key && keys.has(key)) || (doi && dois.has(doi))) {
            duplicates += 1;
            continue;
        }
        remember(entry.source);
        fresh.push(entry);
    }
    return { fresh, duplicates };
}

export interface FromBibtexInput {
    bibtex?: unknown;
    parentId?: unknown;
    skipFirst?: unknown;
    skipDuplicates?: unknown;
}

/** What `literature.fromBibtex` answers. `skipped` is only ever non-zero when duplicates were asked about. */
export interface FromBibtexResult {
    ids: string[];
    skipped: number;
}

/** The body of `literature.fromBibtex`: one `literature` container per entry, in the file's order. */
export async function createFromBibtex(input: FromBibtexInput, ctx: ContainerContext): Promise<FromBibtexResult> {
    if (typeof input.bibtex !== "string" || !input.bibtex.trim()) {
        throw new Error("literature.fromBibtex needs BibTeX text.");
    }
    const parentId = typeof input.parentId === "string" ? input.parentId : (ctx.container.value.parentId ?? null);

    const parsed = parseSources(input.bibtex);
    let wanted = input.skipFirst === true ? parsed.slice(1) : parsed;
    let skipped = 0;

    if (input.skipDuplicates === true) {
        // A place with no parent is the top of somebody's tree, which holds no shelf to compare with.
        const siblings = parentId ? await everyChild(ctx.containers, parentId) : [];
        const existing = siblings
            .filter((child) => child.type === "literature")
            .map((child) => readSource(child.config, child.title));
        const { fresh, duplicates } = withoutDuplicates(wanted, existing);
        wanted = fresh;
        skipped = duplicates;
    }

    const ids: string[] = [];
    for (const entry of wanted) {
        const container = await ctx.containers.create({
            type: "literature",
            parentId,
            title: entry.title || entry.source.citationKey || "Untitled source",
            config: sourceConfig(entry.source)
        });
        ids.push(container.id);
    }
    return { ids, skipped };
}

// --- files from the desktop -----------------------------------------------------------------------

/** The types a `.bib` is announced as. Most systems announce it as nothing, so the name decides too. */
const bibtexTypes = ["text/x-bibtex", "application/x-bibtex"];

/** Whether a dropped file is a bibliography, by its extension or its type. */
export function isBibtexFile(file: Pick<File, "name" | "type">): boolean {
    return file.name.toLowerCase().endsWith(".bib") || bibtexTypes.includes(file.type.toLowerCase());
}

/**
 * `.bib` files dropped from the desktop, imported into `parentId`, with one toast per file.
 *
 * **Per file**, because a person who drops three bibliographies wants to know that the second one was
 * empty, and a total would hide it. Duplicates are skipped and said so rather than imported, because
 * dropping the same export again after adding two papers to it is the ordinary way to top a shelf up.
 *
 * Anything that is not a `.bib` is left alone and named in a warning: this plugin stores no bytes, and
 * a PDF dropped on a library has no source to belong to.
 */
export async function importBibtexFiles(
    ctx: ContainerContext,
    files: readonly File[],
    parentId: string
): Promise<string[]> {
    const bib = files.filter(isBibtexFile);
    const other = files.filter((file) => !isBibtexFile(file));
    if (other.length > 0) {
        ctx.ui.toast("Only .bib files can be imported here", {
            kind: "warning",
            description: other.map((file) => file.name).join(", ")
        });
    }
    if (bib.length === 0) {
        return [];
    }

    const capability = await ctx.capabilities.get("literature.fromBibtex");
    if (!capability) {
        ctx.ui.toast("BibTeX cannot be imported here", { kind: "error" });
        return [];
    }

    const created: string[] = [];
    // One at a time: each file is a run of creates against the write limit, and the toasts should
    // arrive in the order the files were dropped.
    for (const file of bib) {
        created.push(...(await importBibtexFile(ctx, capability, file, parentId)));
    }
    return created;
}

/**
 * One dropped `.bib` imported into `parentId` through `literature.fromBibtex`, with its toast.
 * Resolves to the ids created — none when the file was empty, held nothing new or failed.
 */
async function importBibtexFile(
    ctx: ContainerContext,
    capability: CapabilityHandle,
    file: File,
    parentId: string
): Promise<string[]> {
    try {
        const text = await file.text();
        if (parseSources(text).length === 0) {
            ctx.ui.toast(`No BibTeX entries in ${file.name}`, { kind: "warning" });
            return [];
        }
        const result = (await capability.invoke({
            containerId: ctx.containerId,
            bibtex: text,
            parentId,
            skipDuplicates: true
        })) as Partial<FromBibtexResult> | undefined;
        const ids = result?.ids ?? [];
        const skipped = result?.skipped ?? 0;
        ctx.ui.toast(
            ids.length > 0
                ? `Imported ${ids.length} ${ids.length === 1 ? "source" : "sources"} from ${file.name}`
                : `Nothing new in ${file.name}`,
            {
                kind: ids.length > 0 ? "success" : "info",
                description:
                    skipped > 0
                        ? `Skipped ${skipped} ${skipped === 1 ? "duplicate" : "duplicates"} already here.`
                        : undefined
            }
        );
        return ids;
    } catch (error) {
        ctx.log.warn(`could not import ${file.name}`, { error: String(error) });
        ctx.ui.toast(`${file.name} could not be imported`, {
            kind: "error",
            description: error instanceof Error ? error.message : undefined
        });
        return [];
    }
}
