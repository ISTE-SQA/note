import { shallowRef, type ShallowRef } from "vue";

/**
 * The shell's `confirm`, as a promise.
 *
 * Plugins get this through `UiApi.confirm` and must not reach for `window.confirm`: the native dialog
 * blocks the whole page — including the sync socket and every other container instance — and it is
 * rendered outside the shell's theme. One shared dialog, mounted once in `App.vue`, is the whole
 * implementation.
 */

export interface ConfirmRequest {
    question: string;
    description?: string;
    confirmLabel?: string;
}

export const pendingConfirmation: ShallowRef<ConfirmRequest | undefined> = shallowRef(undefined);

let settle: ((answer: boolean) => void) | undefined;

/**
 * Asks the shell's confirm dialog a question and resolves to the answer. A newer request resolves the
 * one still open to `false`.
 */
export function requestConfirmation(
    question: string,
    options?: { description?: string; confirmLabel?: string }
): Promise<boolean> {
    // A second request while one is open declines the first rather than queueing it: the caller of a
    // question nobody can see any more has already lost the context it was asked in.
    settle?.(false);
    return new Promise<boolean>((resolve) => {
        settle = resolve;
        pendingConfirmation.value = { question, ...options };
    });
}

/** Settles the open confirmation and closes the dialog. Called by the dialog; a no-op when nothing is open. */
export function answerConfirmation(answer: boolean): void {
    const resolve = settle;
    settle = undefined;
    pendingConfirmation.value = undefined;
    resolve?.(answer);
}
