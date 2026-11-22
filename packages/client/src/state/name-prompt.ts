import { shallowRef, type ShallowRef } from "vue";

/**
 * Asking for a name, as a promise — the phone's rename and create (`NamePromptDialog`).
 *
 * The desktop renames in the row, and a phone cannot: the on-screen keyboard takes half the screen, the
 * row scrolls under it, and the box is a few characters wide. Creating is worse, because the desktop's
 * order — make it, open it, then rename the row — opens the new thing over the tree on a phone, and the
 * row whose box was meant to take the name is on a screen that is no longer in front. So the phone asks
 * first and creates with the answer.
 *
 * Same shape as `state/confirm.ts`: one dialog mounted in `App.vue`, and a second request declines the
 * first.
 */

export interface NameRequest {
    title: string;
    initial: string;
    confirmLabel?: string;
}

export const pendingName: ShallowRef<NameRequest | undefined> = shallowRef(undefined);

let settle: ((answer: string | undefined) => void) | undefined;

/** Resolves to the trimmed name, or `undefined` when the dialog was dismissed or left empty. */
export function requestName(
    title: string,
    options: { initial?: string; confirmLabel?: string } = {}
): Promise<string | undefined> {
    settle?.(undefined);
    return new Promise<string | undefined>((resolve) => {
        settle = resolve;
        pendingName.value = { title, initial: options.initial ?? "", confirmLabel: options.confirmLabel };
    });
}

/**
 * Settles the open name prompt with the trimmed answer, `undefined` when it was dismissed or blank, and
 * closes the dialog.
 */
export function answerName(answer: string | undefined): void {
    const resolve = settle;
    settle = undefined;
    pendingName.value = undefined;
    const name = answer?.trim();
    resolve?.(name ? name : undefined);
}
