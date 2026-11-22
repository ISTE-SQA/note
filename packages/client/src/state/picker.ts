import { shallowRef, type ShallowRef } from "vue";

/**
 * The shell's container picker, as a promise — the same shape as `state/confirm.ts` and for the same
 * reason.
 *
 * Plugins reach it through `UiApi.pickContainer`. It belongs to the shell rather than to whoever
 * needs it because only the shell has the tree and the user's permissions; a picker built inside a
 * plugin would offer containers the user cannot open, and would have to be built again by the next
 * plugin that wanted one.
 */

export interface PickerRequest {
    title?: string;
    /** Container types to offer. Empty or absent means every type the user can see. */
    types?: string[];
}

export const pendingPick: ShallowRef<PickerRequest | undefined> = shallowRef(undefined);

let settle: ((containerId: string | null) => void) | undefined;

/**
 * Opens the shell's container picker and resolves to the chosen id, or `null` when it is cancelled or
 * replaced by a newer request.
 */
export function requestContainer(options?: PickerRequest): Promise<string | null> {
    // A second request cancels the first rather than queueing it: whoever asked can no longer see
    // the question, and answering it later would insert something where nobody is looking.
    settle?.(null);
    return new Promise<string | null>((resolve) => {
        settle = resolve;
        pendingPick.value = options ?? {};
    });
}

/** Settles the open pick and closes the picker; `null` means cancelled. Called by the picker dialog. */
export function answerPick(containerId: string | null): void {
    const resolve = settle;
    settle = undefined;
    pendingPick.value = undefined;
    resolve?.(containerId);
}
