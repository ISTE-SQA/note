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

import { ExpressionError, maxSteps, maxStringLength } from "./workflow-expressions/bounds.js";
import { functions } from "./workflow-expressions/functions.js";
import { parse } from "./workflow-expressions/parser.js";
import type { Node } from "./workflow-expressions/parser.js";
import { equal, number, text, truthy } from "./workflow-expressions/values.js";

export { ExpressionError } from "./workflow-expressions/bounds.js";
export { functionDocs } from "./workflow-expressions/functions.js";
export type { FunctionDoc } from "./workflow-expressions/functions.js";
export { branchPresets, transformPresets } from "./workflow-expressions/presets.js";
export type { BranchPreset, TransformPreset } from "./workflow-expressions/presets.js";
export { formatDate, truthy } from "./workflow-expressions/values.js";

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
/** Evaluates `source` with `scope` as its variables. Throws {@link ExpressionError} and nothing else. */
export function evaluate(source: string, scope: Scope): unknown {
    const trimmed = source.trim();
    if (trimmed === "") {
        return null;
    }
    return new Machine(scope).evaluate(parse(trimmed));
}

/** A node's sub-expressions, in the order they are written. */
function childrenOf(node: Node): readonly Node[] {
    switch (node.kind) {
        case "unary":
            return [node.operand];
        case "binary":
            return [node.left, node.right];
        case "conditional":
            return [node.test, node.then, node.otherwise];
        case "call":
            return node.args;
        case "member":
            return [node.target];
        case "index":
            return [node.target, node.index];
        case "literal":
        case "name":
            return [];
    }
}

/**
 * Parses the expression and hands `visit` every node of it, each before its sub-expressions. An empty
 * expression has none. False when it will not parse (or the walk throws), true otherwise.
 */
function visitNodes(source: string, visit: (node: Node) => void): boolean {
    const walk = (node: Node): void => {
        visit(node);
        childrenOf(node).forEach(walk);
    };
    try {
        if (source.trim() !== "") {
            walk(parse(source.trim()));
        }
    } catch {
        return false;
    }
    return true;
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
    const parsed = visitNodes(source, (node) => {
        if (node.kind === "name" && !found.includes(node.name)) {
            found.push(node.name);
        }
    });
    return parsed ? found : [];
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
    const parsed = visitNodes(source, (node) => {
        if (node.kind === "member" && node.target.kind === "name") {
            const target = node.target.name;
            const already = found.some((entry) => entry.name === target && entry.property === node.name);
            if (!already) {
                found.push({ name: target, property: node.name });
            }
        }
    });
    return parsed ? found : [];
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
