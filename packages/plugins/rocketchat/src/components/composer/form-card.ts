/**
 * A draft that is a form (ADR 0231), as the composer draws it: one card instead of an editor.
 *
 * A module of its own because it is a pure reading of the draft's settings — the form the service
 * stored on it, or the command and answers the agent drafted — and none of it touches the document.
 */

import { computed, type ComputedRef, type Ref } from "vue";
import { draftedCommand, type ChatCommand, type CommandCall } from "../../lib/commands";
import { formFields, matchAnswers, readForm, readFormValues, valueOf, type StoredForm } from "../../lib/surface";

/** What the card says: the form's title, and a line about what is in it. */
interface FormCard {
    title: string;
    summary: string;
}

/** What the card says about an opened form after its title: the first thing written into it. */
function summaryOf(form: StoredForm | undefined, settings: ComputedRef<Record<string, unknown>>): string {
    if (!form) {
        return "";
    }
    const { values } = matchAnswers(form.view, settings.value.answers, readFormValues(settings.value));
    for (const field of formFields(form.view)) {
        const value = valueOf(field, values);
        if ((field.kind === "text" || field.kind === "multiline") && typeof value === "string" && value.trim()) {
            return value.trim().split("\n")[0]!;
        }
    }
    return form.args ?? "";
}

/** The card for a draft that is a form — opened or drafted — read in that order. */
function cardOf(
    heldForm: ComputedRef<StoredForm | undefined>,
    draftedForm: ComputedRef<CommandCall | undefined>,
    settings: ComputedRef<Record<string, unknown>>,
    formSummary: ComputedRef<string>
): FormCard | undefined {
    const form = heldForm.value;
    if (form) {
        return { title: form.view.title?.text || "A form", summary: formSummary.value };
    }
    const drafted = draftedForm.value;
    if (drafted) {
        const command = drafted.command;
        // The line's own words, else what the agent drafted for the form's first text field — the
        // question. Not "the first answer": the stored config's key order is the database's.
        const answers = settings.value.answers as Record<string, unknown> | undefined;
        const lead = command.formLead ? answers?.[command.formLead] : undefined;
        const first = typeof lead === "string" ? lead : undefined;
        return {
            title: command.formTitle || command.description || `/${command.command}`,
            summary: drafted.args || first || ""
        };
    }
    return undefined;
}

/**
 * The form a draft is, read from its settings as they are now (`settings`).
 *
 * `heldForm` is the app form this draft holds, unsubmitted — and then **the form is the draft** (ADR
 * 0231). The box draws it as one card instead of an editor, so there is nowhere to write beside it, and
 * a draft holds at most one form because `form` is one value. What a command line opens either replaces
 * the draft it was the whole of, or goes into a draft of its own beside the message it was written above.
 *
 * `draftedForm` is a form the agent drafted (`command` and `answers`) and nobody has opened yet. It is
 * the form as much as an opened one is — the same card — and opening it runs the command, so the app's
 * own form comes up with the answers in it. Re-read on every `revision`, because it reads the text.
 *
 * `card` is the card the box draws instead of an editor, for a draft that is a form — opened or drafted.
 */
export function useFormCard(
    settings: ComputedRef<Record<string, unknown>>,
    text: () => string,
    revision: Ref<number>,
    commands: () => readonly ChatCommand[]
): {
    heldForm: ComputedRef<StoredForm | undefined>;
    draftedForm: ComputedRef<CommandCall | undefined>;
    card: ComputedRef<FormCard | undefined>;
} {
    const heldForm = computed(() => readForm(settings.value));
    const draftedForm = computed(() => {
        void revision.value;
        return heldForm.value ? undefined : draftedCommand(settings.value, text(), commands());
    });
    const card = computed(() => cardOf(heldForm, draftedForm, settings, formSummary));
    const formSummary = computed(() => summaryOf(heldForm.value, settings));
    return { heldForm, draftedForm, card };
}
