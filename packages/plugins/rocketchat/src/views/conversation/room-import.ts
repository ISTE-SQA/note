/**
 * "Import the whole history" (ADR 0069), from the top of the transcript: started here, watched as a
 * job while it runs — from here or from anywhere else — and said in one line over the transcript.
 *
 * A module of its own because the import is the plugin service's work, not the window's: all the view
 * does is ask how far it has got, and read the room again once when it is over.
 */
import { computed, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from "vue";
import type { RoomWindow } from "./model";

/** What the service says about an import of this room (`importStatus`), while one is running. */
interface ImportRun {
    phase: "reading" | "writing";
    read: number;
    written: number;
    total: number;
}

/** The import's state, and the view's way of reading the room again once it is over. */
interface ImportState {
    win: RoomWindow;
    reload: () => Promise<void>;
    importing: Ref<boolean>;
    importRun: Ref<ImportRun | undefined>;
    importPoll: ReturnType<typeof setTimeout> | undefined;
    importAskedAt: number;
}

/** What {@link useRoomImport} hands the view. */
interface RoomImport {
    importing: Ref<boolean>;
    importRun: Ref<ImportRun | undefined>;
    importLine: ComputedRef<string>;
    importWholeRoom(): Promise<void>;
    stopImport(): Promise<void>;
    arrivalsMayBeAnImport(): void;
}

/**
 * The import of the room in `win`; `reload` reads the room again when one ends. Call during setup:
 * this asks at once whether one is running, and again whenever the room changes.
 *
 * The room is read again from RocketChat, from now back to its first message, and what is mirrored
 * now is replaced by it. That is a re-import rather than a page above what is here, because a page
 * above what is here is exactly the operation that put nine years of backfill after two months of
 * live messages and hid everything said since.
 *
 * Answered immediately, and **watched as a job rather than as a stream of changes** (ADR 0179). The
 * import runs in the plugin's service; what this view does while it runs is ask how far it has got,
 * every couple of seconds, and say so. Every message the import writes is still a change on this
 * room, and taking each one as something to draw — a read, a text fetch, a row mounted and one
 * dropped — was a request pair per message through the desktop app's main process for as long as the
 * import lasted. The transcript is read again once, when it is over.
 */
export function useRoomImport(win: RoomWindow, reload: () => Promise<void>): RoomImport {
    const state: ImportState = {
        win,
        reload,
        importing: ref(false),
        importRun: ref<ImportRun | undefined>(),
        importPoll: undefined,
        importAskedAt: 0
    };
    const { importRun } = state;
    watch(
        win.roomId,
        () => {
            importRun.value = undefined;
            void checkImport(state);
        },
        { immediate: true }
    );
    onBeforeUnmount(() => clearTimeout(state.importPoll));
    const importLine = computed(() => {
        const run = importRun.value;
        if (!run) {
            return "";
        }
        if (run.phase === "writing") {
            return `Importing the whole history: writing ${run.written.toLocaleString()} of ${run.total.toLocaleString()} messages…`;
        }
        return `Importing the whole history: ${run.read.toLocaleString()} messages read from RocketChat so far…`;
    });
    return {
        importing: state.importing,
        importRun,
        importLine,
        importWholeRoom: () => importWholeRoom(state),
        stopImport: () => stopImport(state),
        arrivalsMayBeAnImport: () => arrivalsMayBeAnImport(state)
    };
}

async function importWholeRoom(state: ImportState): Promise<void> {
    const { ctx, roomId, failure } = state.win;
    state.importing.value = true;
    try {
        await ctx.rpc({ containerId: roomId.value, action: "reimport", payload: { full: true } });
        await checkImport(state);
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        state.importing.value = false;
    }
}

async function checkImport(state: ImportState): Promise<void> {
    const { ctx, roomId } = state.win;
    clearTimeout(state.importPoll);
    const asking = roomId.value;
    let run: ImportRun | undefined;
    try {
        const answer = (await ctx.rpc({ containerId: asking, action: "importStatus" })) as
            | ({ running?: boolean } & Partial<ImportRun>)
            | undefined;
        if (answer?.running) {
            run = {
                phase: answer.phase === "writing" ? "writing" : "reading",
                read: answer.read ?? 0,
                written: answer.written ?? 0,
                total: answer.total ?? 0
            };
        }
    } catch (error) {
        // A service that predates the question, a reader who may not ask it, no network: nothing to say.
        ctx.log.debug("could not ask whether this room is being imported", { error: String(error) });
    }
    if (roomId.value !== asking) {
        return;
    }
    const wasRunning = state.importRun.value !== undefined;
    state.importRun.value = run;
    if (run) {
        state.importPoll = setTimeout(() => void checkImport(state), 2000);
    } else if (wasRunning) {
        // Over: the room holds what was imported and nothing this window was showing before it.
        await state.reload();
    }
}

async function stopImport(state: ImportState): Promise<void> {
    const { ctx, roomId, failure } = state.win;
    try {
        await ctx.rpc({ containerId: roomId.value, action: "stopFetching" });
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    }
}

/**
 * An import started from somewhere else — the tree's "Fetch the whole history", another window —
 * is noticed by the messages it writes: while they arrive, whether one is running is asked again, at
 * most every five seconds.
 */
function arrivalsMayBeAnImport(state: ImportState): void {
    if (Date.now() - state.importAskedAt < 5000) {
        return;
    }
    state.importAskedAt = Date.now();
    void checkImport(state);
}
