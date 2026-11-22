/**
 * What a value means as text, as a number, as a truth and as a date — the coercions every operator and
 * function goes through, and the date formatting. A module of its own because the evaluator and the
 * function table both read values this way and neither owns the rules.
 */

import { ExpressionError } from "./bounds.js";

// --- values --------------------------------------------------------------------------------------

/** Any value as a string: empty for null, ISO for a date, JSON for an object or array. */
export function text(value: unknown): string {
    if (value === null || value === undefined) {
        return "";
    }
    if (value instanceof Date) {
        return value.toISOString();
    }
    if (typeof value === "object") {
        return JSON.stringify(value);
    }
    return String(value);
}

/** Any value as a number: a date as its milliseconds, text parsed after trimming, NaN when it is none. */
export function number(value: unknown): number {
    if (typeof value === "number") {
        return value;
    }
    if (value instanceof Date) {
        return value.getTime();
    }
    const parsed = Number(text(value).trim());
    return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/**
 * Truthiness, and it is **not** JavaScript's.
 *
 * `"0"` and `"false"` are false here, because the values arriving on a port come from a model's JSON,
 * a form field and a container's config, and in all three the string "false" means false to whoever
 * wrote it. An empty array and an empty object are false for the same reason: `branch` on "did the
 * search find anything" is the commonest condition in the product and `hits` is an array.
 */
export function truthy(value: unknown): boolean {
    if (value === null || value === undefined || value === false) {
        return false;
    }
    if (typeof value === "number") {
        return value !== 0 && Number.isFinite(value);
    }
    if (typeof value === "string") {
        const trimmed = value.trim().toLowerCase();
        return trimmed !== "" && trimmed !== "0" && trimmed !== "false";
    }
    if (Array.isArray(value)) {
        return value.length > 0;
    }
    if (value instanceof Date) {
        return !Number.isNaN(value.getTime());
    }
    if (typeof value === "object") {
        return Object.keys(value).length > 0;
    }
    return true;
}

/** `==`: null equals only null, then numeric, date, truth or text comparison by the first type either side has. */
export function equal(left: unknown, right: unknown): boolean {
    if (left === null || left === undefined || right === null || right === undefined) {
        return (left ?? null) === (right ?? null);
    }
    if (typeof left === "number" || typeof right === "number") {
        return number(left) === number(right);
    }
    if (left instanceof Date || right instanceof Date) {
        return number(left) === number(right);
    }
    if (typeof left === "boolean" || typeof right === "boolean") {
        return truthy(left) === truthy(right);
    }
    return text(left) === text(right);
}

/** Any value as a date: a number as milliseconds, text parsed. Throws {@link ExpressionError} when it is not one. */
export function toDate(value: unknown): Date {
    if (value instanceof Date) {
        return value;
    }
    if (typeof value === "number") {
        return new Date(value);
    }
    const parsed = new Date(text(value));
    if (Number.isNaN(parsed.getTime())) {
        throw new ExpressionError(`${text(value).slice(0, 40)} is not a date.`, 0);
    }
    return parsed;
}

/** The English weekday names, Sunday first, as `Date.getDay` counts. */
export const weekdayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const monthNames = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December"
];

const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

/**
 * Date formatting, in the tokens people already expect from every other tool that does this.
 *
 * **Local time, not UTC.** "The document for the day it was received" means the day it was in the
 * reader's evening, and a run at 23:30 filed under tomorrow is the bug this decides against. The
 * instance's timezone is what "local" means — a per-user one is a setting the platform does not have
 * yet, and when it does this is the single place that changes.
 */
export function formatDate(value: Date, pattern: string): string {
    const replacements: Record<string, string> = {
        YYYY: String(value.getFullYear()),
        YY: pad(value.getFullYear() % 100),
        MMMM: monthNames[value.getMonth()]!,
        MMM: monthNames[value.getMonth()]!.slice(0, 3),
        MM: pad(value.getMonth() + 1),
        DD: pad(value.getDate()),
        dddd: weekdayNames[value.getDay()]!,
        ddd: weekdayNames[value.getDay()]!.slice(0, 3),
        HH: pad(value.getHours()),
        mm: pad(value.getMinutes()),
        ss: pad(value.getSeconds())
    };
    return pattern.replace(/YYYY|YY|MMMM|MMM|MM|dddd|ddd|DD|HH|mm|ss/g, (token) => replacements[token] ?? token);
}
