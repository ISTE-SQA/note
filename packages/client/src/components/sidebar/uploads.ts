import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import { canContain } from "@/state/container-types";
import {
    containersById,
    ensureContainer,
    expanded,
    placeWritten,
    recordAdded,
    select,
    toggleExpanded
} from "@/state/containers";
import { requestConfirmation } from "@/state/confirm";
import { dragging } from "@/state/drag";
import { importingTypes, importInto, shellCapabilities } from "@/state/plugins";
import type { CapabilityHandle } from "@note/plugin-api";
import { permissionAtLeast, type Container } from "@note/protocol";
import { ref, watch } from "vue";
import { toast } from "vue-sonner";

/**
 * Dropping files from the desktop onto the tree (Note.md §6.2: "drop of external files uploads into
 * the target").
 *
 * The sidebar does not know what any of the containers it makes are, and deliberately so:
 *
 * - **A file a type says it can be made from** (the manifest's `imports`) becomes that type — a `.md`
 *   a document, a `.hyl` a diagram, an `.excalidraw` a drawing. The shell creates the container,
 *   titled after the file without its extension, and hands the file to the type's `importFile`.
 * - **Everything else is a file**, through the `file.create` capability (§2.5), asked for by name.
 *   An installation without the file plugin says so rather than the tree assuming one.
 * - **A folder is a directory**, and what is in it goes in it. Dragging a folder used to upload the
 *   folder itself as though it were a file, and the upload failed, because a folder has no bytes.
 *
 * A type that cannot read a file after all — an `.excalidraw` that is not JSON — is no reason to lose
 * it: the empty container goes, and the file is kept as a file.
 */
const capabilityName = "file.create";

/**
 * Beyond this many files a drop asks first. A folder dragged by mistake — a home directory, a project
 * with its `node_modules` — is otherwise thousands of containers, one round trip at a time.
 */
const askAbove = 200;

/** `dataTransfer.files` is empty during `dragover`; `types` is the only thing readable that early. */
export function carriesExternalFiles(transfer: DataTransfer | null): boolean {
    return transfer ? [...transfer.types].includes("Files") : false;
}

// --- where a drop lands --------------------------------------------------------------------------

/**
 * The container a file drag over the tree would land in, so that **every row showing it lights up**
 * rather than the row under the pointer.
 *
 * They are not the same row when the pointer is over something that holds no files — a drawing, a
 * chat, a file. Those used to take the drop anyway, and the server refused it after the upload had
 * been asked for ("A File cannot be put inside a Drawing"). A file dropped onto a file means the
 * folder that file is in, which is what every desktop file manager has taught people it means.
 */
export const fileDropTarget = ref<string | undefined>();

watch(dragging, (carrying) => {
    if (!carrying) {
        fileDropTarget.value = undefined;
    }
});

/** Where files dropped on `row` go: into it when it holds files, beside it when it does not. */
export function fileTargetFor(row: Container): string | undefined {
    if (takesFiles(row)) {
        return row.id;
    }
    const parent = row.parentId ? containersById.get(row.parentId) : undefined;
    return parent && takesFiles(parent) ? parent.id : undefined;
}

/**
 * A link is never a place: what is dropped on a link to a folder should not vanish into the link's
 * own (empty, childless) row. It goes beside the link, like a drop on a file does.
 */
function takesFiles(row: Container): boolean {
    return !row.linkTo && permissionAtLeast(row.permission, "edit") && canContain(row.type, "file");
}

// --- what was dropped ----------------------------------------------------------------------------

export type Dropped = { kind: "file"; file: File } | { kind: "folder"; name: string; children: Dropped[] };

/**
 * What a drop carries, folders walked.
 *
 * **Call it inside the `drop` handler, before anything is awaited.** A `DataTransfer` is emptied the
 * moment its event returns, so the entries are taken synchronously and walked afterwards — the walk
 * itself is asynchronous, and the entries stay readable after the event.
 *
 * A browser without `webkitGetAsEntry` (the name is historical; every current engine has it) gets the
 * flat `files` list, which is what this did before folders were understood.
 */
export function readDrop(transfer: DataTransfer | null): Promise<Dropped[]> {
    const items = [...(transfer?.items ?? [])].filter((item) => item.kind === "file");
    const entries = items.map((item) => item.webkitGetAsEntry?.() ?? null);
    if (entries.length === 0 || entries.some((entry) => entry === null)) {
        const files = [...(transfer?.files ?? [])];
        return Promise.resolve(files.map((file) => ({ kind: "file", file })));
    }
    return Promise.all(entries.map((entry) => walk(entry!, true))).then((walked) =>
        walked.filter((item): item is Dropped => item !== undefined)
    );
}

/**
 * One entry, and everything under it.
 *
 * Hidden entries are left behind **inside** a folder and only there: `.git`, `.obsidian`, `.DS_Store`
 * are the machine's, and a vault dragged in would otherwise bring a thousand objects of version
 * history with it. A dotfile dragged in on its own is one somebody chose.
 */
async function walk(entry: FileSystemEntry, chosen: boolean): Promise<Dropped | undefined> {
    if (!chosen && entry.name.startsWith(".")) {
        return undefined;
    }
    if (isFile(entry)) {
        const file = await new Promise<File>((resolve, reject) => entry.file(resolve, reject));
        return { kind: "file", file };
    }
    if (isDirectory(entry)) {
        const children = await Promise.all((await readAll(entry)).map((child) => walk(child, false)));
        return {
            kind: "folder",
            name: entry.name,
            children: children
                .filter((child): child is Dropped => child !== undefined)
                .sort((a, b) => nameCollator.compare(nameOf(a), nameOf(b)))
        };
    }
    return undefined;
}

/** `readEntries` answers in batches — a hundred at a time in Chromium — until it answers with none. */
async function readAll(directory: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
    const reader = directory.createReader();
    const all: FileSystemEntry[] = [];
    for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
        if (batch.length === 0) {
            return all;
        }
        all.push(...batch);
    }
}

function isFile(entry: FileSystemEntry): entry is FileSystemFileEntry {
    return entry.isFile;
}

function isDirectory(entry: FileSystemEntry): entry is FileSystemDirectoryEntry {
    return entry.isDirectory;
}

/** `2 Notes` before `10 Notes`, as a file manager lists them. The order a folder's contents arrive in. */
const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function nameOf(item: Dropped): string {
    return item.kind === "file" ? item.file.name : item.name;
}

function countFiles(items: readonly Dropped[]): number {
    return items.reduce((sum, item) => sum + (item.kind === "file" ? 1 : countFiles(item.children)), 0);
}

// --- making it -----------------------------------------------------------------------------------

/** The type `name` becomes in a parent of `parentType`, by the longest extension that claims it. */
export function importerFor(
    name: string,
    parentType: string,
    importers: readonly { type: string; extensions: readonly string[] }[]
): { type: string; extension: string } | undefined {
    const lower = name.toLowerCase();
    let best: { type: string; extension: string } | undefined;
    for (const importer of importers) {
        if (!canContain(parentType, importer.type)) {
            continue;
        }
        for (const extension of importer.extensions) {
            // A file called `.md` is a dotfile with no name, not a nameless page.
            if (lower.endsWith(extension) && lower.length > extension.length) {
                if (!best || extension.length > best.extension.length) {
                    best = { type: importer.type, extension };
                }
            }
        }
    }
    return best;
}

/**
 * The same as a drop, from the system's file chooser: what a phone has instead of a drag (the "New…"
 * menu's "Files…"). Must run inside the tap that asked for it — a chooser opened from anywhere else is
 * refused by the browser without a word, so this is called from the menu item's `select` directly.
 */
export function chooseFilesInto(parentId: string): void {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.addEventListener(
        "change",
        () => {
            const files = [...(input.files ?? [])];
            if (files.length > 0) {
                void addDropped(
                    parentId,
                    files.map((file) => ({ kind: "file", file }))
                );
            }
        },
        { once: true }
    );
    input.click();
}

/** What {@link addDropped} made. */
export interface Added {
    /** What was made at the top of the drop, in order. */
    made: string[];
    /** How many files could not be added; each was already reported. */
    failed: number;
}

/** One drop in progress: what it can make things with, and the running account of what it made. */
interface DropRun {
    readonly label: string;
    readonly total: number;
    readonly progress: string | number;
    readonly importers: Awaited<ReturnType<typeof importingTypes>>;
    readonly fileCapability: CapabilityHandle | undefined;
    readonly made: { id: string; title: string }[];
    readonly failed: string[];
    converted: number;
    done: number;
    lastMade: string | undefined;
}

/** Counts one file as handled, and says so on the toast when there is more than one. */
function tick(run: DropRun): void {
    run.done += 1;
    if (run.total > 1) {
        toast.loading(`Adding ${run.label}… ${run.done} of ${run.total}`, { id: run.progress });
    }
}

/** Makes one file in `into`: as the type that imports it if there is one, as a file otherwise. */
async function addFile(run: DropRun, into: Container, file: File): Promise<string | undefined> {
    const importer = importerFor(file.name, into.type, run.importers);
    if (importer) {
        try {
            const id = await importAs(into.id, importer.type, file, file.name.slice(0, -importer.extension.length));
            run.converted += 1;
            return id;
        } catch (error) {
            // Kept as a file below: whatever this type could not read, the bytes are still worth
            // having, and somebody can open them elsewhere.
            logger.warn(`could not read ${file.name} as a ${importer.type}; keeping it as a file`, error);
        }
    }
    if (!run.fileCapability) {
        throw new Error("No installed plugin provides a file container type.");
    }
    if (!canContain(into.type, "file")) {
        throw new Error("A file cannot be put here.");
    }
    // `containerId` is the parent, and is the argument the platform routes the call by; the
    // provider reads `parentId` for the same value because that is what it means to it.
    const result = (await run.fileCapability.invoke({
        containerId: into.id,
        parentId: into.id,
        name: file.name,
        type: file.type,
        bytes: file
    })) as { containerId?: string } | undefined;
    return result?.containerId;
}

/**
 * Makes `item` in `into`. `top` says `into` is where the drop landed, and what is made there is
 * what the undo names — anything deeper goes to the trash with the directory it is in.
 */
async function addItem(run: DropRun, into: Container, item: Dropped, top: boolean): Promise<void> {
    if (item.kind === "file") {
        try {
            const id = await addFile(run, into, item.file);
            if (id) {
                run.lastMade = id;
                if (top) {
                    run.made.push({ id, title: item.file.name });
                }
            }
        } catch (error) {
            run.failed.push(item.file.name);
            logger.warn(`could not add ${item.file.name}`, error);
        } finally {
            tick(run);
        }
        return;
    }
    // A folder that cannot be a directory here — dropped onto a document, say — is not refused:
    // what is in it lands where it was dropped, which is the part the person was carrying.
    let folder: Container | undefined;
    if (canContain(into.type, "directory")) {
        try {
            folder = await api.createContainer({ parentId: into.id, type: "directory", title: item.name });
            placeWritten(folder);
            if (top) {
                run.made.push({ id: folder.id, title: item.name });
            }
        } catch (error) {
            logger.warn(`could not make a directory for ${item.name}; adding what is in it here`, error);
        }
    }
    for (const child of item.children) {
        await addItem(run, folder ?? into, child, folder ? false : top);
    }
}

/** Reports a finished drop: failures, the undo step, the log line, and where the tree looks next. */
async function finishDrop(run: DropRun, parentId: string, dropped: readonly Dropped[]): Promise<Added> {
    const { label, total, made, failed } = run;
    toast.dismiss(run.progress);
    if (failed.length > 0) {
        toast.error(failed.length === total ? `Could not add ${label}` : `Could not add ${failed.length} of ${total}`, {
            description: failed.join(", ")
        });
    }
    if (made.length === 0) {
        return { made: [], failed: failed.length };
    }

    await recordAdded(dropped.length === 1 ? `Added “${label}”` : `Added ${label}`, made);
    if (run.converted > 0) {
        logger.info(
            `dropped files: ${run.converted} converted, ${total - run.converted - failed.length} kept as files`
        );
    }
    // A collapsed target is opened, which also fetches its children. An expanded one is refreshed by
    // the `containerChanged` frame the creation produced — the same path every plugin-created
    // container arrives on.
    if (!expanded.has(parentId)) {
        toggleExpanded(parentId);
    }
    if (run.lastMade) {
        select(run.lastMade);
    }
    return { made: made.map((entry) => entry.id), failed: failed.length };
}

/**
 * Makes containers for everything dropped, into `parentId`, as one step on the undo stack.
 *
 * Sequential rather than parallel: an upload is a digest, a PUT and a server-side read of the object,
 * and ten of those at once would compete for the same bandwidth and finish no sooner — and one at a
 * time is what keeps a dropped folder in the order it was listed in.
 */
export async function addDropped(parentId: string, dropped: readonly Dropped[]): Promise<Added> {
    const total = countFiles(dropped);
    if (dropped.length === 0) {
        return { made: [], failed: 0 };
    }
    if (
        total > askAbove &&
        !(await requestConfirmation(`Add ${total} files?`, {
            description: "Everything in the folders you dropped becomes a container here, one at a time.",
            confirmLabel: `Add ${total} files`
        }))
    ) {
        return { made: [], failed: 0 };
    }

    const label = dropped.length === 1 ? nameOf(dropped[0]!) : `${dropped.length} items`;
    // Up before anything is awaited: straight after the app opens, the wait below is for the plugins
    // to finish loading, and that is seconds with nothing else on screen to say the drop was taken.
    const progress = toast.loading(`Adding ${label}…`);
    let parent: Container;
    let importers: Awaited<ReturnType<typeof importingTypes>>;
    let fileCapability: CapabilityHandle | undefined;
    try {
        parent = await ensureContainer(parentId);
        // Before the capability, because it waits for the plugins to have loaded — which the lookup
        // below only waits four seconds for.
        importers = await importingTypes();
        fileCapability = await shellCapabilities.get(capabilityName);
    } catch (error) {
        toast.dismiss(progress);
        toast.error(`Could not add ${label}`, { description: String(error) });
        return { made: [], failed: total };
    }

    const run: DropRun = {
        label,
        total,
        progress,
        importers,
        fileCapability,
        made: [],
        failed: [],
        converted: 0,
        done: 0,
        lastMade: undefined
    };
    for (const item of dropped) {
        await addItem(run, parent, item, true);
    }
    return finishDrop(run, parentId, dropped);
}

/**
 * A container of `type` under `parentId`, filled from `file` by the type's own `importFile`.
 *
 * Made by the shell rather than by the plugin so that every type gets the same three things for free:
 * the title, the placement in the tree, and the cleanup. An import that throws leaves no empty page
 * behind — it goes to the trash, where the file plugin's own failed uploads go too.
 */
async function importAs(parentId: string, type: string, file: File, title: string): Promise<string> {
    const created = await api.createContainer({ parentId, type, title: title.trim() || file.name });
    placeWritten(created);
    try {
        await importInto(created.id, type, file);
    } catch (error) {
        await api.deleteContainer(created.id).catch(() => undefined);
        throw error;
    }
    return created.id;
}
