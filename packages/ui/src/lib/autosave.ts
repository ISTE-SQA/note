/** What {@link autosave} hands back. Plain functions, so they can be destructured. */
export interface Autosave {
    /** Saves 400ms after the last call; nothing at all for somebody who may not edit. */
    schedule(): void;
    /** Saves now. A failure is reported through `failed` rather than thrown. */
    write(): Promise<void>;
    /**
     * Whether something typed here is waiting to be saved or being saved. A change to the container
     * that arrives meanwhile is this instance's own echo, or older than what is on screen, and must
     * not replace it: without the guard every debounced write bounced back and reset the caret to the
     * end of the field being typed in.
     */
    busy(): boolean;
    /** A save that is waiting, done now rather than after the wait. */
    flush(): void;
    /** For the view's dispose: the wait is dropped and, for an editor, the save done once more. */
    dispose(): void;
}

/**
 * The debounced save of a form that writes its container as it is typed in.
 *
 * `busy` stays true for 50ms after a save settles — one tick after the write, so the
 * `containerChanged` frame it causes is the one ignored.
 */
export function autosave(options: {
    canEdit: () => boolean;
    save: () => Promise<void>;
    failed: (error: unknown) => void;
}): Autosave {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let writing = false;
    /** Typed here and not yet written: newer than anything that can arrive, and about to be saved. */
    let pending = false;

    async function write(): Promise<void> {
        writing = true;
        pending = false;
        try {
            await options.save();
        } catch (error) {
            options.failed(error);
        } finally {
            setTimeout(() => (writing = false), 50);
        }
    }

    return {
        schedule() {
            if (!options.canEdit()) {
                return;
            }
            clearTimeout(timer);
            pending = true;
            timer = setTimeout(() => void write(), 400);
        },
        write,
        busy: () => writing || pending,
        flush() {
            if (pending) {
                clearTimeout(timer);
                void write();
            }
        },
        dispose() {
            clearTimeout(timer);
            if (options.canEdit()) {
                void write();
            }
        }
    };
}
