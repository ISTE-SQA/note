/**
 * An app's form on a draft, sealed by the service that received it (ADR 0231; security review
 * 2026-12-14, H4).
 *
 * A draft is a person's writing, so its `config` is anybody's with `edit` on the room — a grantee's,
 * and the agent's through `edit_container`. Every press and the submit go to the app the stored view
 * names, with the view's id and the ids of its blocks and actions, **as the owner's RocketChat
 * account**. A view that were only a field on the draft would therefore let a grantee tell any app of
 * the owner's anything, by writing a `form` of their own. So the service seals the form it stored —
 * the view exactly as the app sent it, and the command that opened it — with an HMAC under its own
 * token, which nothing that writes drafts holds, as the courier seals a send (`sealed.ts`); and it
 * presses and submits only a form whose seal verifies over exactly that draft and exactly that form.
 *
 * The seal sits inside `form`, so a window that writes the draft's config back from an older copy
 * writes an older form and its own seal together, never one without the other. What was typed
 * (`formValues`) is not sealed: it is content, and `viewState` sends only the fields the sealed view has.
 */
import { sealHolds, sealRequest } from "@note/plugin-sdk-server";
import { readForm, type StoredForm } from "../../src/lib/surface.js";
import { record } from "../../src/lib/uikit.js";

/**
 * `form` sealed for `draftId` under `key`, ready to be written as the draft's `form`: what `readForm`
 * reads, and the service's seal over the rest.
 */
export function sealForm(key: string, draftId: string, form: StoredForm): StoredForm & { seal: string } {
    const bare: StoredForm & { seal?: string } = { ...form };
    delete bare.seal;
    return { ...bare, seal: sealRequest(key, draftId, bare) };
}

/**
 * The draft's form, only if this service sealed it for this draft and nothing in it changed since;
 * `undefined` for a draft with no form, one from before forms were sealed, or one somebody wrote.
 */
export function sealedFormOf(
    key: string,
    draftId: string,
    config: Record<string, unknown> | null | undefined
): StoredForm | undefined {
    const raw = record(config?.form);
    if (!raw) {
        return undefined;
    }
    const { seal, ...bare } = raw;
    return sealHolds(key, draftId, bare, seal) ? readForm({ form: bare }) : undefined;
}

/** The command line a stored form was opened with (`/poll Lunch?`), or nothing for one a message's button opened. */
export function formLine(form: StoredForm): string | undefined {
    return form.command ? `/${form.command}${form.args ? ` ${form.args}` : ""}` : undefined;
}
