import { shallowRef, type ShallowRef } from "vue";

/**
 * The shell's icon grid, as a promise — the same shape as `state/picker.ts` and `state/confirm.ts`,
 * and for the same reason.
 *
 * Plugins reach it through `UiApi.pickIcon`. It belongs to the shell because the icon set is the
 * shell's: `sidebar/icons.ts` loads lucide once, into a chunk shared by every glyph in the product,
 * and it is the only thing that knows which names resolve. A plugin that shipped its own grid would
 * either bundle sixteen hundred icons a second time or offer a shortlist somebody's icon is not on.
 *
 * Resolves to the chosen name, `null` for "no icon", and `undefined` when it was cancelled — three
 * outcomes and not two, because "clear it" and "leave it alone" are different answers and a caller
 * that cannot tell them apart will wipe an icon somebody pressed Escape over.
 */

export interface IconPickerRequest {
    /** The name currently set, so the grid opens with it selected. */
    icon?: string | null;
    /** What is being given an icon, for the sentence under the dialog's title. */
    subject?: string;
}

export const pendingIconPick: ShallowRef<IconPickerRequest | undefined> = shallowRef(undefined);

let settle: ((icon: string | null | undefined) => void) | undefined;

/**
 * Opens the shell's icon grid. Resolves to a name, `null` for "no icon", or `undefined` when cancelled
 * or replaced by a newer request — see the module comment for why those differ.
 */
export function requestIcon(options?: IconPickerRequest): Promise<string | null | undefined> {
    // A second request cancels the first rather than queueing it, exactly as the container picker
    // does: whoever asked can no longer see the question.
    settle?.(undefined);
    return new Promise<string | null | undefined>((resolve) => {
        settle = resolve;
        pendingIconPick.value = options ?? {};
    });
}

/** Settles the open icon pick and closes the grid, with the same three outcomes as {@link requestIcon}. */
export function answerIconPick(icon: string | null | undefined): void {
    const resolve = settle;
    settle = undefined;
    pendingIconPick.value = undefined;
    resolve?.(icon);
}
