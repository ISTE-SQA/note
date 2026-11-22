import type { ContainerContext } from "@note/plugin-api";
import { ref, type Ref } from "vue";
import { looksLikeIcs, parseIcs } from "./ics.js";
import { collectEvents, describeImport, planImport, runImport } from "./import.js";

/**
 * Taking `.ics` files into a calendar view — from the menu's file input and from a file dropped on the
 * view (ADR 0153).
 *
 * The view's half of an import: which file was chosen, whether one is being read, the drop
 * highlight, and the toasts. What an import writes is `import.ts`; this only feeds it files.
 */

/** What the import needs from the calendar view. */
export interface IcsImportOptions {
    /** The calendar's context; the import writes into its container. */
    readonly ctx: ContainerContext;
    /** The platform's locale, which names the month folders imported events are filed under. */
    readonly locale: string;
    /** An embedded calendar takes no drops: it is a block of the document around it. */
    readonly isEmbed: boolean;
    /** Without edit permission there is no import to offer. */
    readonly canEdit: Readonly<Ref<boolean>>;
    /** Re-reads the view's entries once something was imported. */
    readonly load: () => Promise<void>;
}

/** The state and handlers the view's file input and its root element bind. */
export interface IcsImport {
    /** True while files are being read, which disables the menu item. */
    importing: Ref<boolean>;
    /** The hidden file input, bound by `ref="importInput"`. */
    importInput: Ref<HTMLInputElement | null>;
    /** The input's `change`: imports the file chosen from "Import .ics file…". */
    importFile: (event: Event) => Promise<void>;
    /** True while a file drag is over the view, which outlines it. */
    droppingFiles: Ref<boolean>;
    /** The view's `dragover`. */
    onFileDragOver: (event: DragEvent) => void;
    /** The view's `dragleave`. */
    onFileDragLeave: (event: DragEvent) => void;
    /** The view's `drop`. */
    onFileDrop: (event: DragEvent) => void;
}

/**
 * Makes the import's state and handlers, in the order the view created them. Call once, from the
 * view's setup.
 */
export function useIcsImport(options: IcsImportOptions): IcsImport {
    const importing = ref(false);
    const importInput = ref<HTMLInputElement | null>(null);
    const droppingFiles = ref(false);
    const state: ImportState = { options, importing, droppingFiles };
    return {
        importing,
        importInput,
        importFile: (event) => importFile(state, event),
        droppingFiles,
        onFileDragOver: (event) => onFileDragOver(state, event),
        onFileDragLeave: (event) => onFileDragLeave(state, event),
        onFileDrop: (event) => onFileDrop(state, event)
    };
}

/** What the steps below share: the view's options and the two flags they set. */
interface ImportState {
    readonly options: IcsImportOptions;
    readonly importing: Ref<boolean>;
    readonly droppingFiles: Ref<boolean>;
}

/** The file chosen from the menu's "Import .ics file…". */
async function importFile(state: ImportState, event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    // Cleared at once, so choosing the same file again — the updated timetable — fires `change`.
    input.value = "";
    if (file) {
        await importFiles(state, [file]);
    }
}

/**
 * Reads `.ics` files into this calendar (ADR 0153), from the menu or from a drop. Repeatable: events
 * the calendar already holds are matched by `UID` and updated rather than added twice — see
 * `lib/import.ts`. One at a time, so the second file is matched against what the first one wrote.
 *
 * Judged by the contents and not the name: an invitation saved from a mail client is as often
 * `invite.ics` as `meeting` with no extension at all, and a file called `.ics` that is not one is
 * refused by name in the toast rather than by a cursor that says no and does not say why.
 */
async function importFiles(state: ImportState, files: readonly File[]): Promise<void> {
    if (files.length === 0 || state.importing.value) {
        return;
    }
    state.importing.value = true;
    const refused: string[] = [];
    try {
        for (const file of files) {
            const text = await file.text();
            if (!looksLikeIcs(text)) {
                refused.push(file.name);
                continue;
            }
            const existing = await collectEvents(state.options.ctx.containers, state.options.ctx.containerId);
            const plan = planImport(parseIcs(text), existing);
            const result = await runImport(
                state.options.ctx.containers,
                state.options.ctx.containerId,
                state.options.locale,
                plan,
                existing,
                (error) =>
                    state.options.ctx.log.warn("an imported event could not be written", { error: String(error) })
            );
            state.options.ctx.ui.toast(describeImport(result), { kind: result.failed > 0 ? "warning" : "success" });
        }
        if (refused.length > 0) {
            state.options.ctx.ui.toast(
                refused.length === 1 ? "That is not an iCalendar file" : "Those are not iCalendar files",
                {
                    description: `${refused.join(", ")} — a calendar takes .ics files exported from a calendar.`,
                    kind: "error"
                }
            );
        }
        if (refused.length < files.length) {
            await state.options.load();
        }
    } catch (error) {
        state.options.ctx.ui.toast("The file could not be imported", { description: String(error), kind: "error" });
    } finally {
        state.importing.value = false;
    }
}

/**
 * **Dropping an `.ics` on the calendar imports it**, the same as choosing it from the menu.
 *
 * Nothing used to listen, so the browser refused the drop with a no-entry cursor while the menu
 * beside it read the same file perfectly well (reported 2026-10-06). The whole view is the target
 * rather than a box somebody has to find, because there is only one thing a file dropped on a
 * calendar can mean. Only a file drag: a container dragged in from the tree is the pane's, which
 * opens or files it, and the grid's own moves and resizes are pointer events, not drags.
 *
 * Not in an embed — that is a block of the document around it, whose own drop takes files — and not
 * without edit permission, where the import would only fail.
 */
function takesFiles(state: ImportState, event: DragEvent): boolean {
    return (
        !state.options.isEmbed &&
        state.options.canEdit.value &&
        [...(event.dataTransfer?.types ?? [])].includes("Files")
    );
}

function onFileDragOver(state: ImportState, event: DragEvent): void {
    if (!takesFiles(state, event)) {
        return;
    }
    // `types` says "Files" and nothing about which, so every file is taken here and the ones that
    // are not calendars are named on drop.
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer!.dropEffect = "copy";
    state.droppingFiles.value = true;
}

/** Crossing onto a child is a `dragleave` too; only leaving the view ends the highlight. */
function onFileDragLeave(state: ImportState, event: DragEvent): void {
    if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) {
        state.droppingFiles.value = false;
    }
}

function onFileDrop(state: ImportState, event: DragEvent): void {
    state.droppingFiles.value = false;
    if (!takesFiles(state, event)) {
        return;
    }
    // Both: without `preventDefault` the browser opens the file in place of the application, and the
    // pane around this view has drop handlers of its own.
    event.preventDefault();
    event.stopPropagation();
    // Read before anything is awaited: the transfer is emptied when this handler returns.
    void importFiles(state, [...(event.dataTransfer?.files ?? [])]);
}
