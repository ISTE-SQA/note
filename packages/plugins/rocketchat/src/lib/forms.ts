import { inject, provide, ref, shallowRef, watch, type InjectionKey, type Ref } from "vue";

/**
 * Which app form a window has been asked to show (ADR 0231).
 *
 * A form is held by a draft and drawn by the conversation of the room the draft is in
 * (`CommandForm.vue`), but two different places ask for it: the composer, when Enter runs a command or
 * reopens a draft's form, and a button in a message whose app answered with a form. Neither owns the
 * other, so they meet here. Per window, like `outgoing.ts`: what is open is this window's business, and
 * the form itself — what is in it, what was typed — is on the draft for every window to see.
 */
export interface FormRequest {
    roomId: string;
    draftId: string;
    /**
     * The view that asked — the conversation or the opened draft the composer or message is in. Two
     * views of one room can be open at once (the room in one tab, its draft in another), and only the
     * one somebody is looking at should draw the form.
     */
    host?: symbol;
    /** Bumped on every ask, so asking again for the form already showing opens it again. */
    at: number;
}

export const askedForm = shallowRef<FormRequest>();

const hostKey: InjectionKey<symbol> = Symbol("chat-form-host");

/** Called by a view that draws forms: its own key, handed to every composer and message inside it. */
export function provideFormHost(): symbol {
    const host = Symbol("form host");
    provide(hostKey, host);
    return host;
}

/** The view a composer or a message is drawn in, for {@link askForm}. Call during setup. */
export function useFormHost(): symbol | undefined {
    return inject(hostKey, undefined);
}

/** Asks for a draft's form to be opened in a room — by the view behind `host`, or any view of the room. */
export function askForm(roomId: string, draftId: string, host?: symbol): void {
    askedForm.value = { roomId, draftId, at: Date.now(), ...(host ? { host } : {}) };
}

/** Whether a request is this view's to draw: its own, or one with no view behind it for its room. */
export function isFor(request: FormRequest | undefined, host: symbol, roomId: string): request is FormRequest {
    return !!request && request.roomId === roomId && (request.host === undefined || request.host === host);
}

/**
 * Called during setup by a view that draws forms for a room: provides its host key
 * ({@link provideFormHost}) and, whenever a form is asked of it ({@link isFor}), names the draft that
 * holds it (`draftId`) and opens the dialog (`open`).
 */
export function useFormRequests(roomId: { readonly value: string }): { draftId: Ref<string>; open: Ref<boolean> } {
    const draftId = ref("");
    const open = ref(false);
    const host = provideFormHost();
    watch(askedForm, (asked) => {
        if (isFor(asked, host, roomId.value)) {
            draftId.value = asked.draftId;
            open.value = true;
        }
    });
    return { draftId, open };
}
