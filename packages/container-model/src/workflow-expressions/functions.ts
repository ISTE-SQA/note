/**
 * The functions an expression may call, and the help text the editor shows for them. A module of its
 * own because the table is the language's whole reach: nothing outside it is callable.
 */

import { equal, formatDate, number, text, toDate, truthy, weekdayNames } from "./values.js";

// --- functions -----------------------------------------------------------------------------------

export interface FunctionDoc {
    name: string;
    signature: string;
    description: string;
}

type Fn = (args: unknown[], position: number) => unknown;

/**
 * Everything an expression may call. There is no other way to reach a function from here — no
 * globals, no methods on values, no property lookup that resolves to code.
 */
export const functions: Record<string, Fn> = {
    concat: (args) => args.map(text).join(""),
    join: (args) => {
        const [list, separator] = args;
        const parts = Array.isArray(list) ? list : [list];
        return parts.map(text).join(text(separator ?? ", "));
    },
    upper: (args) => text(args[0]).toUpperCase(),
    lower: (args) => text(args[0]).toLowerCase(),
    trim: (args) => text(args[0]).trim(),
    len: (args) => {
        const value = args[0];
        return Array.isArray(value) ? value.length : text(value).length;
    },
    slice: (args) => text(args[0]).slice(number(args[1] ?? 0), args[2] === undefined ? undefined : number(args[2])),
    contains: (args) => {
        const haystack = args[0];
        const needle = args[1];
        return Array.isArray(haystack)
            ? haystack.some((entry) => equal(entry, needle))
            : text(haystack).toLowerCase().includes(text(needle).toLowerCase());
    },
    startsWith: (args) => text(args[0]).toLowerCase().startsWith(text(args[1]).toLowerCase()),
    endsWith: (args) => text(args[0]).toLowerCase().endsWith(text(args[1]).toLowerCase()),
    replace: (args) => text(args[0]).split(text(args[1])).join(text(args[2])),
    split: (args) => text(args[0]).split(text(args[1] ?? "\n")),
    first: (args) => (Array.isArray(args[0]) ? (args[0][0] ?? null) : (args[0] ?? null)),
    at: (args) => (Array.isArray(args[0]) ? (args[0][number(args[1] ?? 0)] ?? null) : null),
    count: (args) => (Array.isArray(args[0]) ? args[0].length : args[0] === undefined || args[0] === null ? 0 : 1),

    now: () => new Date(),
    date: (args) => (args.length === 0 ? new Date() : toDate(args[0])),
    format: (args) => formatDate(toDate(args[0] ?? new Date()), text(args[1] ?? "YYYY-MM-DD")),
    addDays: (args) => {
        const base = toDate(args[0]);
        const moved = new Date(base.getTime());
        moved.setDate(moved.getDate() + Math.trunc(number(args[1] ?? 0)));
        return moved;
    },
    addHours: (args) => new Date(toDate(args[0]).getTime() + Math.trunc(number(args[1] ?? 0)) * 3_600_000),
    year: (args) => toDate(args[0] ?? new Date()).getFullYear(),
    month: (args) => toDate(args[0] ?? new Date()).getMonth() + 1,
    day: (args) => toDate(args[0] ?? new Date()).getDate(),
    weekday: (args) => weekdayNames[toDate(args[0] ?? new Date()).getDay()]!,

    number: (args) => number(args[0]),
    round: (args) => {
        const places = Math.trunc(number(args[1] ?? 0));
        const factor = 10 ** Math.max(0, Math.min(10, places));
        return Math.round(number(args[0]) * factor) / factor;
    },
    floor: (args) => Math.floor(number(args[0])),
    ceil: (args) => Math.ceil(number(args[0])),
    abs: (args) => Math.abs(number(args[0])),
    min: (args) => Math.min(...args.flat().map(number)),
    max: (args) => Math.max(...args.flat().map(number)),
    sum: (args) => args.flat().reduce<number>((total, value) => total + number(value), 0),

    /**
     * An object, from alternating keys and values: `record("append", summary)`.
     *
     * It exists because the two operations a graph reaches for most — `create_container` and
     * `edit_container` — take a **`fields` object**, and without this there was no way to build one:
     * a summary could be computed and then had nowhere to go. The alternative considered was
     * expanding `fields` into a port per property on the canvas, which cannot be done honestly
     * because which properties are legal depends on the container *type*, and the type is itself an
     * input to the same node.
     *
     * An odd number of arguments drops the trailing key rather than pairing it with nothing.
     */
    record: (args) => {
        const value: Record<string, unknown> = {};
        for (let i = 0; i + 1 < args.length; i += 2) {
            value[text(args[i])] = args[i + 1] ?? null;
        }
        return value;
    },
    /** Two objects, shallowly, with the second winning. For adding a field to what a step returned. */
    merge: (args) => {
        const target: Record<string, unknown> = {};
        for (const argument of args) {
            if (argument !== null && typeof argument === "object" && !Array.isArray(argument)) {
                Object.assign(target, argument);
            }
        }
        return target;
    },
    not: (args) => !truthy(args[0]),
    if: (args) => (truthy(args[0]) ? args[1] : args[2]) ?? null,
    coalesce: (args) => args.find((value) => value !== null && value !== undefined && value !== "") ?? null,
    text: (args) => text(args[0]),
    json: (args) => {
        try {
            return JSON.parse(text(args[0]));
        } catch {
            return null;
        }
    }
};

/** For the editor's help panel. Generated from the same table the evaluator uses. */
export const functionDocs: FunctionDoc[] = [
    { name: "concat", signature: "concat(a, b, …)", description: "Joins everything into one string." },
    { name: "join", signature: "join(list, separator)", description: "Joins a list with a separator." },
    { name: "upper", signature: "upper(a)", description: "Upper case." },
    { name: "lower", signature: "lower(a)", description: "Lower case." },
    { name: "trim", signature: "trim(a)", description: "Removes surrounding whitespace." },
    { name: "len", signature: "len(a)", description: "Characters in a string, or entries in a list." },
    { name: "slice", signature: "slice(a, from, to)", description: "Part of a string." },
    { name: "contains", signature: "contains(a, b)", description: "Whether a contains b, ignoring case." },
    { name: "startsWith", signature: "startsWith(a, b)", description: "Whether a begins with b." },
    { name: "endsWith", signature: "endsWith(a, b)", description: "Whether a ends with b." },
    { name: "replace", signature: "replace(a, find, with)", description: "Replaces every occurrence." },
    { name: "split", signature: "split(a, separator)", description: "Cuts a string into a list." },
    { name: "first", signature: "first(list)", description: "The first entry, or the value itself." },
    { name: "at", signature: "at(list, n)", description: "The nth entry, counting from zero." },
    { name: "count", signature: "count(list)", description: "How many entries." },
    { name: "now", signature: "now()", description: "This moment." },
    { name: "date", signature: "date(a)", description: "Reads a date out of a string or a number." },
    {
        name: "format",
        signature: 'format(date, "YYYY-MM-DD")',
        description: "A date as text. YYYY MM DD dddd HH mm ss."
    },
    { name: "addDays", signature: "addDays(date, n)", description: "Moves a date by whole days." },
    { name: "addHours", signature: "addHours(date, n)", description: "Moves a date by whole hours." },
    { name: "year", signature: "year(date)", description: "The year, as a number." },
    { name: "month", signature: "month(date)", description: "The month, 1–12." },
    { name: "day", signature: "day(date)", description: "The day of the month." },
    { name: "weekday", signature: "weekday(date)", description: "Monday, Tuesday, …" },
    { name: "number", signature: "number(a)", description: "Reads a number out of text." },
    { name: "round", signature: "round(a, places)", description: "Rounds to a number of places." },
    { name: "floor", signature: "floor(a)", description: "Rounds down." },
    { name: "ceil", signature: "ceil(a)", description: "Rounds up." },
    { name: "abs", signature: "abs(a)", description: "Drops the sign." },
    { name: "min", signature: "min(a, b, …)", description: "The smallest." },
    { name: "max", signature: "max(a, b, …)", description: "The largest." },
    { name: "sum", signature: "sum(a, b, …)", description: "Adds everything up." },
    {
        name: "record",
        signature: 'record("key", value, …)',
        description: "Builds an object. What `fields` on a create or edit step takes."
    },
    { name: "merge", signature: "merge(a, b)", description: "Two objects, shallowly, second winning." },
    { name: "not", signature: "not(a)", description: "The opposite." },
    { name: "if", signature: "if(test, then, else)", description: "One value or the other." },
    { name: "coalesce", signature: "coalesce(a, b, …)", description: "The first that is not empty." },
    { name: "text", signature: "text(a)", description: "Anything, as a string." },
    { name: "json", signature: "json(a)", description: "Reads JSON out of a string." }
];
