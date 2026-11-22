/**
 * How the agent's words about a form are read — by the form as it opens (`matchAnswers`) and by the
 * check against the form the server remembers (`checkAnswers`) alike.
 *
 * A module of its own so that both read a name, a value and a list of answers the same way: a field the
 * agent calls "Options:" in one is not a different field from "options" in the other.
 */

import { record, str } from "../uikit";

/** A name or a label as it is compared: lower case, single spaces, no trailing punctuation. */
export function normal(text: string): string {
    return text
        .toLowerCase()
        .replace(/[\s*:?.]+$/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

/** A value the agent gave, as the texts it says: a list's strings and numbers, or the one scalar; else none. */
export function asStrings(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value.flatMap((entry) =>
            typeof entry === "string" || typeof entry === "number" ? [String(entry)] : []
        );
    }
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? [String(value)] : [];
}

/** The agent's answers as name/value pairs: a list of `{ field | key | name, value }`, or an object. */
export function answerPairs(answers: unknown): [string, unknown][] {
    return Array.isArray(answers)
        ? answers.flatMap((entry) => {
              const raw = record(entry);
              const name = str(raw?.field) || str(raw?.key) || str(raw?.name);
              return name ? [[name, raw?.value] as [string, unknown]] : [];
          })
        : Object.entries(record(answers) ?? {});
}
