/**
 * The little expression language `transform` and `branch` are written in.
 *
 * ### Why there is a language here at all
 *
 * "Summarise the mail and put it in the document for the day it arrived" needs a date formatted, a
 * title concatenated and an emptiness tested, and none of those is worth an operation, a node kind or
 * a plugin. The alternative — a Math node, a Text node, a Date node, each with its own form — was
 * considered and turned down: every new function would be a new node type, and joining two of them
 * would cost two boxes and a wire to express `a + " " + b`.
 *
 * ### Why it is written out rather than pulled in
 *
 * `eval` and `new Function` are not available: the server's CSP-shaped rule about untrusted input is
 * the least of it — a workflow is stored in a container, containers are shared, and an expression is
 * therefore a string one person can write and another person's account will execute. So this is a
 * parser and a tree-walking evaluator with no host access at all: no globals, no property lookup on
 * anything but plain data, no way to reach a function that was not put in {@link functions}, and hard
 * bounds on depth, iterations and string length.
 *
 * ### The shape of it
 *
 * A Pratt parser over a hand-written lexer, and an evaluator that returns `unknown`. Values are JSON
 * values plus `Date` — which is the one thing that makes date arithmetic legible and is confined to
 * the date functions and `format`. Errors are thrown as {@link ExpressionError} with the position, so
 * the canvas can point at the character.
 */

/** An expression that cannot be parsed or evaluated, and where in its source the trouble is. */
export class ExpressionError extends Error {
    constructor(
        message: string,
        readonly position: number
    ) {
        super(message);
        this.name = "ExpressionError";
    }
}

/** Guards against a pathological expression: nesting, work done, and the size of what comes out. */
const maxDepth = 40;
const maxSteps = 10_000;
const maxStringLength = 100_000;

// --- lexer ---------------------------------------------------------------------------------------

type TokenType = "number" | "string" | "name" | "op" | "end";

interface Token {
    type: TokenType;
    value: string;
    position: number;
}

const operators = [
    "&&",
    "||",
    "==",
    "!=",
    "<=",
    ">=",
    "<",
    ">",
    "+",
    "-",
    "*",
    "/",
    "%",
    "!",
    "(",
    ")",
    ",",
    ".",
    "[",
    "]",
    "?",
    ":"
];

/**
 * The string literal opened by the quote at `start`: its text with `\n`, `\t` and any other escaped
 * character read, and the index just past the closing quote. Throws when the quote is never closed.
 */
function lexString(source: string, start: number, quote: string): { text: string; next: number } {
    let i = start + 1;
    let text = "";
    while (i < source.length && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < source.length) {
            const escaped = source[i + 1]!;
            text += escaped === "n" ? "\n" : escaped === "t" ? "\t" : escaped;
            i += 2;
            continue;
        }
        text += source[i];
        i += 1;
    }
    if (i >= source.length) {
        throw new ExpressionError("This quote is never closed.", start);
    }
    return { text, next: i + 1 };
}

function lex(source: string): Token[] {
    const tokens: Token[] = [];
    let i = 0;
    while (i < source.length) {
        const char = source[i]!;
        if (/\s/.test(char)) {
            i += 1;
            continue;
        }
        if (/[0-9]/.test(char) || (char === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
            const start = i;
            while (i < source.length && /[0-9.]/.test(source[i]!)) {
                i += 1;
            }
            tokens.push({ type: "number", value: source.slice(start, i), position: start });
            continue;
        }
        if (char === '"' || char === "'") {
            const start = i;
            const read = lexString(source, i, char);
            i = read.next;
            tokens.push({ type: "string", value: read.text, position: start });
            continue;
        }
        if (/[A-Za-z_$]/.test(char)) {
            const start = i;
            while (i < source.length && /[A-Za-z0-9_$]/.test(source[i]!)) {
                i += 1;
            }
            tokens.push({ type: "name", value: source.slice(start, i), position: start });
            continue;
        }
        const operator = operators.find((candidate) => source.startsWith(candidate, i));
        if (!operator) {
            throw new ExpressionError(`${char} means nothing here.`, i);
        }
        tokens.push({ type: "op", value: operator, position: i });
        i += operator.length;
    }
    tokens.push({ type: "end", value: "", position: source.length });
    return tokens;
}

// --- parser --------------------------------------------------------------------------------------

type Node =
    | { kind: "literal"; value: unknown }
    | { kind: "name"; name: string; position: number }
    | { kind: "unary"; operator: string; operand: Node; position: number }
    | { kind: "binary"; operator: string; left: Node; right: Node; position: number }
    | { kind: "conditional"; test: Node; then: Node; otherwise: Node }
    | { kind: "call"; name: string; args: Node[]; position: number }
    | { kind: "member"; target: Node; name: string; position: number }
    | { kind: "index"; target: Node; index: Node; position: number };

/** Binding powers. `??`-shaped coalescing is a function (`coalesce`), not an operator. */
const binding: Record<string, number> = {
    "||": 1,
    "&&": 2,
    "==": 3,
    "!=": 3,
    "<": 4,
    "<=": 4,
    ">": 4,
    ">=": 4,
    "+": 5,
    "-": 5,
    "*": 6,
    "/": 6,
    "%": 6
};

class Parser {
    private index = 0;

    constructor(private readonly tokens: Token[]) {}

    private peek(): Token {
        return this.tokens[this.index]!;
    }

    private next(): Token {
        return this.tokens[this.index++]!;
    }

    private expect(value: string): Token {
        const token = this.next();
        if (token.value !== value) {
            throw new ExpressionError(`Expected ${value} here.`, token.position);
        }
        return token;
    }

    parse(): Node {
        const node = this.expression(0, 0);
        const trailing = this.peek();
        if (trailing.type !== "end") {
            throw new ExpressionError(`${trailing.value} is not expected here.`, trailing.position);
        }
        return node;
    }

    private expression(minimum: number, depth: number): Node {
        if (depth > maxDepth) {
            throw new ExpressionError("This expression nests too deeply.", this.peek().position);
        }
        let left = this.unary(depth);
        for (;;) {
            const token = this.peek();
            if (token.type !== "op") {
                break;
            }
            if (token.value === "?") {
                if (minimum > 0) {
                    break;
                }
                this.next();
                const then = this.expression(0, depth + 1);
                this.expect(":");
                const otherwise = this.expression(0, depth + 1);
                left = { kind: "conditional", test: left, then, otherwise };
                continue;
            }
            const power = binding[token.value];
            if (power === undefined || power < minimum) {
                break;
            }
            this.next();
            const right = this.expression(power + 1, depth + 1);
            left = { kind: "binary", operator: token.value, left, right, position: token.position };
        }
        return left;
    }

    private unary(depth: number): Node {
        const token = this.peek();
        if (token.type === "op" && (token.value === "!" || token.value === "-")) {
            this.next();
            return { kind: "unary", operator: token.value, operand: this.unary(depth + 1), position: token.position };
        }
        return this.postfix(this.primary(depth), depth);
    }

    private postfix(target: Node, depth: number): Node {
        let node = target;
        for (;;) {
            const token = this.peek();
            if (token.type !== "op") {
                return node;
            }
            if (token.value === ".") {
                this.next();
                const name = this.next();
                if (name.type !== "name") {
                    throw new ExpressionError("A name has to follow a dot.", name.position);
                }
                node = { kind: "member", target: node, name: name.value, position: name.position };
                continue;
            }
            if (token.value === "[") {
                this.next();
                const index = this.expression(0, depth + 1);
                this.expect("]");
                node = { kind: "index", target: node, index, position: token.position };
                continue;
            }
            return node;
        }
    }

    private primary(depth: number): Node {
        const token = this.next();
        if (token.type === "number") {
            const value = Number(token.value);
            if (!Number.isFinite(value)) {
                throw new ExpressionError(`${token.value} is not a number.`, token.position);
            }
            return { kind: "literal", value };
        }
        if (token.type === "string") {
            return { kind: "literal", value: token.value };
        }
        if (token.type === "name") {
            if (token.value === "true") {
                return { kind: "literal", value: true };
            }
            if (token.value === "false") {
                return { kind: "literal", value: false };
            }
            if (token.value === "null") {
                return { kind: "literal", value: null };
            }
            if (this.peek().value === "(" && this.peek().type === "op") {
                this.next();
                const args: Node[] = [];
                if (this.peek().value !== ")") {
                    for (;;) {
                        args.push(this.expression(0, depth + 1));
                        if (this.peek().value === ",") {
                            this.next();
                            continue;
                        }
                        break;
                    }
                }
                this.expect(")");
                return { kind: "call", name: token.value, args, position: token.position };
            }
            return { kind: "name", name: token.value, position: token.position };
        }
        if (token.value === "(") {
            const node = this.expression(0, depth + 1);
            this.expect(")");
            return node;
        }
        throw new ExpressionError(
            token.value ? `${token.value} is not expected here.` : "The expression ends early.",
            token.position
        );
    }
}

// --- values --------------------------------------------------------------------------------------

function text(value: unknown): string {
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

function number(value: unknown): number {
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

function equal(left: unknown, right: unknown): boolean {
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

function toDate(value: unknown): Date {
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

const weekdayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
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
const functions: Record<string, Fn> = {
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

// --- evaluation ----------------------------------------------------------------------------------

export type Scope = Record<string, unknown>;

class Machine {
    private steps = 0;

    constructor(private readonly scope: Scope) {}

    evaluate(node: Node): unknown {
        this.steps += 1;
        if (this.steps > maxSteps) {
            throw new ExpressionError("This expression does too much work.", 0);
        }
        switch (node.kind) {
            case "literal":
                return node.value;
            case "name": {
                if (!(node.name in this.scope)) {
                    // A missing input reads as empty rather than as an error, because a port that has
                    // not been wired yet is the normal state of a canvas being drawn on, and an
                    // expression that refused would make the node unconfigurable until it was.
                    return null;
                }
                return this.scope[node.name] ?? null;
            }
            case "unary": {
                const value = this.evaluate(node.operand);
                return node.operator === "!" ? !truthy(value) : -number(value);
            }
            case "binary":
                return this.binary(node);
            case "conditional":
                return truthy(this.evaluate(node.test)) ? this.evaluate(node.then) : this.evaluate(node.otherwise);
            case "call":
                return this.call(node);
            case "member":
                return this.member(node);
            case "index":
                return this.index(node);
        }
    }

    /** A call of one of the expression language's own functions, with its arguments evaluated first. */
    private call(node: Extract<Node, { kind: "call" }>): unknown {
        const fn = functions[node.name];
        if (!fn) {
            throw new ExpressionError(`There is no function called ${node.name}.`, node.position);
        }
        const args = node.args.map((argument) => this.evaluate(argument));
        const value = fn(args, node.position);
        if (typeof value === "string" && value.length > maxStringLength) {
            throw new ExpressionError(`${node.name} produced more text than a value may hold.`, node.position);
        }
        return value;
    }

    /** `a.b`: an own property of a plain object, or null. */
    private member(node: Extract<Node, { kind: "member" }>): unknown {
        const target = this.evaluate(node.target);
        // Only own, enumerable properties of a plain object. No prototype chain, so
        // `constructor`, `__proto__` and every method on Object are simply absent.
        if (target === null || typeof target !== "object" || Array.isArray(target)) {
            return null;
        }
        return Object.prototype.hasOwnProperty.call(target, node.name)
            ? ((target as Record<string, unknown>)[node.name] ?? null)
            : null;
    }

    /** `a[b]`: an element of an array, an own property of an object, or null. */
    private index(node: Extract<Node, { kind: "index" }>): unknown {
        const target = this.evaluate(node.target);
        const index = this.evaluate(node.index);
        if (Array.isArray(target)) {
            return target[Math.trunc(number(index))] ?? null;
        }
        if (target !== null && typeof target === "object") {
            const key = text(index);
            return Object.prototype.hasOwnProperty.call(target, key)
                ? ((target as Record<string, unknown>)[key] ?? null)
                : null;
        }
        return null;
    }

    private binary(node: Extract<Node, { kind: "binary" }>): unknown {
        if (node.operator === "&&") {
            const left = this.evaluate(node.left);
            return truthy(left) ? this.evaluate(node.right) : left;
        }
        if (node.operator === "||") {
            const left = this.evaluate(node.left);
            return truthy(left) ? left : this.evaluate(node.right);
        }
        const left = this.evaluate(node.left);
        const right = this.evaluate(node.right);
        switch (node.operator) {
            case "==":
                return equal(left, right);
            case "!=":
                return !equal(left, right);
            case "<":
                return compare(left, right) < 0;
            case "<=":
                return compare(left, right) <= 0;
            case ">":
                return compare(left, right) > 0;
            case ">=":
                return compare(left, right) >= 0;
            case "+":
                return plus(left, right, node.position);
            case "-":
                return number(left) - number(right);
            case "*":
                return number(left) * number(right);
            case "/": {
                const divisor = number(right);
                return divisor === 0 ? null : number(left) / divisor;
            }
            case "%": {
                const divisor = number(right);
                return divisor === 0 ? null : number(left) % divisor;
            }
            default:
                throw new ExpressionError(`${node.operator} means nothing here.`, node.position);
        }
    }
}

/**
 * `+` is concatenation when either side is text, and arithmetic otherwise — which is JavaScript's
 * rule and, here, the one people expect: `"Mail from " + from` is what somebody types first, every
 * time.
 */
function plus(left: unknown, right: unknown, position: number): unknown {
    if (typeof left === "string" || typeof right === "string") {
        const joined = text(left) + text(right);
        if (joined.length > maxStringLength) {
            throw new ExpressionError("That produces more text than a value may hold.", position);
        }
        return joined;
    }
    return number(left) + number(right);
}

function compare(left: unknown, right: unknown): number {
    if (left instanceof Date || right instanceof Date) {
        return number(left) - number(right);
    }
    if (typeof left === "number" || typeof right === "number") {
        const a = number(left);
        const b = number(right);
        return Number.isNaN(a) || Number.isNaN(b) ? Number.NaN : a - b;
    }
    const a = text(left);
    const b = text(right);
    return a < b ? -1 : a > b ? 1 : 0;
}

const cache = new Map<string, Node>();

/** Parses once and remembers, because a graph on a schedule evaluates the same string for ever. */
function parse(source: string): Node {
    let node = cache.get(source);
    if (!node) {
        node = new Parser(lex(source)).parse();
        if (cache.size > 500) {
            cache.clear();
        }
        cache.set(source, node);
    }
    return node;
}

/** Evaluates `source` with `scope` as its variables. Throws {@link ExpressionError} and nothing else. */
export function evaluate(source: string, scope: Scope): unknown {
    const trimmed = source.trim();
    if (trimmed === "") {
        return null;
    }
    return new Machine(scope).evaluate(parse(trimmed));
}

/**
 * Every name the expression reads, in the order it first meets them.
 *
 * Free names only: `true`, `false` and `null` are literals by the time the parser is done, a call's
 * function name is not a variable, and `a.b` reads `a` and not `b`. So what comes back is exactly the
 * set of things the scope has to contain, which is what makes the check worth having — an expression
 * that names something the step does not have is not an error at run time, it is a `null`, and a
 * branch on `URGENT` is a branch that never fires. That is invisible in a run history and obvious the
 * moment somebody is told about it. (Written on 2026-08-21, from watching a model produce exactly
 * that graph and be told nothing was missing.)
 *
 * Answers with nothing for an expression that will not parse — `checkExpression` has that half.
 */
export function namesIn(source: string): string[] {
    const found: string[] = [];
    const walk = (node: Node): void => {
        switch (node.kind) {
            case "name":
                if (!found.includes(node.name)) {
                    found.push(node.name);
                }
                return;
            case "unary":
                walk(node.operand);
                return;
            case "binary":
                walk(node.left);
                walk(node.right);
                return;
            case "conditional":
                walk(node.test);
                walk(node.then);
                walk(node.otherwise);
                return;
            case "call":
                node.args.forEach(walk);
                return;
            case "member":
                walk(node.target);
                return;
            case "index":
                walk(node.target);
                walk(node.index);
                return;
            case "literal":
                return;
        }
    };
    try {
        if (source.trim() !== "") {
            walk(parse(source.trim()));
        }
    } catch {
        return [];
    }
    return found;
}

/**
 * Every `something.property` the expression reads off a plain name.
 *
 * The companion to {@link namesIn}, and it exists for the same silent failure: reading a property of
 * something that is not an object is `null` rather than an error, so `value.urgent` on a wire that
 * carries a boolean is a branch that never fires and never complains. Only one level, and only off a
 * bare name — `a.b.c` reports `a.b`, which is enough to know whether `a` was the right thing to reach
 * into.
 */
export function membersIn(source: string): { name: string; property: string }[] {
    const found: { name: string; property: string }[] = [];
    const walk = (node: Node): void => {
        switch (node.kind) {
            case "member":
                if (node.target.kind === "name") {
                    const target = node.target.name;
                    const already = found.some((entry) => entry.name === target && entry.property === node.name);
                    if (!already) {
                        found.push({ name: target, property: node.name });
                    }
                }
                walk(node.target);
                return;
            case "unary":
                walk(node.operand);
                return;
            case "binary":
                walk(node.left);
                walk(node.right);
                return;
            case "conditional":
                walk(node.test);
                walk(node.then);
                walk(node.otherwise);
                return;
            case "call":
                node.args.forEach(walk);
                return;
            case "index":
                walk(node.target);
                walk(node.index);
                return;
            case "literal":
            case "name":
                return;
        }
    };
    try {
        if (source.trim() !== "") {
            walk(parse(source.trim()));
        }
    } catch {
        return [];
    }
    return found;
}

/** Parses without running, for the canvas's red underline. Returns the message, or undefined. */
export function checkExpression(source: string): string | undefined {
    try {
        if (source.trim() !== "") {
            parse(source.trim());
        }
        return undefined;
    } catch (error) {
        return error instanceof ExpressionError ? error.message : "That expression cannot be read.";
    }
}

// --- what the picker offers ----------------------------------------------------------------------

export interface TransformPreset {
    id: string;
    label: string;
    description: string;
    icon: string;
    group: string;
    /** The input port names the node starts with. */
    inputs: string[];
    expression: string;
}

/**
 * The presets, which are the answer to "a language is a lot to ask of somebody who wants two strings
 * joined". Each drops in a filled-in expression and the ports it refers to, so the common cases are a
 * click and the uncommon ones are the same node with the text edited.
 */
export const transformPresets: TransformPreset[] = [
    {
        id: "concat",
        label: "Join text",
        description: "Puts values one after another. Edit the expression to change the separator.",
        icon: "type",
        group: "Text & numbers",
        inputs: ["a", "b"],
        expression: 'concat(a, " ", b)'
    },
    {
        id: "today",
        label: "Today's date",
        description: "The current date as 2026-08-20. The shape is yours to change.",
        icon: "calendar-days",
        group: "Text & numbers",
        inputs: [],
        expression: 'format(now(), "YYYY-MM-DD")'
    },
    {
        id: "dateOf",
        label: "The date of",
        description: "Reads a date out of what it is given and writes it as 2026-08-20.",
        icon: "calendar-clock",
        group: "Text & numbers",
        inputs: ["a"],
        expression: 'format(a, "YYYY-MM-DD")'
    },
    {
        id: "sum",
        label: "Add up",
        description: "Arithmetic: + - * / % and brackets.",
        icon: "sigma",
        group: "Text & numbers",
        inputs: ["a", "b"],
        expression: "a + b"
    },
    {
        id: "firstOf",
        label: "First result",
        description: "The first entry of a list — a search's first hit, say.",
        icon: "list-start",
        group: "Text & numbers",
        inputs: ["a"],
        expression: "first(a)"
    },
    {
        id: "fields",
        label: "Make fields",
        description: 'An object for a create or edit step: record("append", a) adds to a document.',
        icon: "braces",
        group: "Text & numbers",
        inputs: ["a"],
        expression: 'record("append", a)'
    },
    {
        id: "expression",
        label: "Expression",
        description: "An empty one. Every function is available; the panel lists them.",
        icon: "braces",
        group: "Text & numbers",
        inputs: ["a", "b"],
        expression: ""
    }
];

/**
 * A `branch` with its condition chosen from a menu rather than written (ADR 0153).
 *
 * The same node kind, runner and ports as a hand-written branch — `preset` only tells the properties
 * panel to draw a menu over the condition, and the catalogue to offer it under its own name. A preset
 * node whose condition somebody then edits by hand is still a correct branch.
 */
export interface BranchPreset {
    id: string;
    label: string;
    description: string;
    icon: string;
    group: string;
    /** The condition it starts with: the first of {@link BranchPreset.choices}. */
    condition: string;
    /** What the menu offers. Each writes its condition verbatim. */
    choices: { id: string; label: string; condition: string }[];
}

export const branchPresets: BranchPreset[] = [
    {
        id: "priority",
        label: "Filter by priority",
        description:
            "Lets through only what is important enough — wire a priority (an event's, say) into it, and " +
            "“Yes” on to the steps that should only happen then.",
        icon: "flag",
        group: "Logic",
        condition: 'value == "high"',
        choices: [
            { id: "high", label: "High only", condition: 'value == "high"' },
            { id: "medium", label: "Medium or high", condition: 'value == "high" || value == "medium"' },
            {
                id: "low",
                label: "Any priority",
                condition: 'value == "high" || value == "medium" || value == "low"'
            },
            { id: "none", label: "No priority set", condition: 'value == ""' }
        ]
    }
];
