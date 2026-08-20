import { describe, expect, it } from "vitest";
import {
    checkExpression,
    evaluate,
    ExpressionError,
    formatDate,
    transformPresets,
    truthy
} from "../src/workflow-expressions.js";

/**
 * The `transform` and `branch` language (ADR 0037).
 *
 * Three things are being asserted here and they are not equally interesting. That the arithmetic
 * works is table stakes. That **truthiness matches what a person meant** is the one that decides
 * whether real graphs behave — every value arriving on a port came out of JSON, a form field or a
 * model, so `"false"` and `[]` are what "no" looks like in practice. And that the evaluator **cannot
 * reach the host** is the one that decides whether a shared workflow is safe to run at all: an
 * expression is a string one person writes and another person's account executes.
 */

const scope = {
    a: "Hello",
    b: "world",
    n: 3,
    zero: 0,
    empty: "",
    list: [1, 2, 3],
    nothing: null,
    mail: { subject: "Invoice 42", from: "billing@example.com", amount: 42 }
};

describe("values and operators", () => {
    it("concatenates with + when either side is text", () => {
        expect(evaluate('a + ", " + b', scope)).toBe("Hello, world");
        expect(evaluate("n + 4", scope)).toBe(7);
        expect(evaluate('"n=" + n', scope)).toBe("n=3");
    });

    it("does arithmetic with the usual precedence", () => {
        expect(evaluate("1 + 2 * 3", {})).toBe(7);
        expect(evaluate("(1 + 2) * 3", {})).toBe(9);
        expect(evaluate("7 % 4", {})).toBe(3);
        expect(evaluate("-n + 1", scope)).toBe(-2);
    });

    it("answers null rather than Infinity for a division by zero", () => {
        // A graph that divides by zero should file nothing, not file "Infinity".
        expect(evaluate("n / 0", scope)).toBeNull();
    });

    it("compares, and compares dates as dates", () => {
        expect(evaluate("n > 2", scope)).toBe(true);
        expect(evaluate('"b" > "a"', {})).toBe(true);
        expect(evaluate('date("2026-08-20") > date("2026-08-19")', {})).toBe(true);
    });

    it("short-circuits && and ||", () => {
        expect(evaluate("empty || b", scope)).toBe("world");
        expect(evaluate("a && n", scope)).toBe(3);
    });

    it("takes a conditional", () => {
        expect(evaluate('n > 2 ? "big" : "small"', scope)).toBe("big");
    });
});

describe("truthiness is the product's, not JavaScript's", () => {
    it("treats the strings a form and a model produce as false", () => {
        // `"false"` out of a checkbox and `"0"` out of a text field both mean no to whoever wrote
        // them. JavaScript says both are true, which would send every such branch the wrong way.
        expect(truthy("false")).toBe(false);
        expect(truthy("0")).toBe(false);
        expect(truthy("   ")).toBe(false);
        expect(truthy("no")).toBe(true);
    });

    it("treats an empty list and an empty object as false", () => {
        // The commonest condition in the product is "did the search find anything", and `hits` is an
        // array.
        expect(truthy([])).toBe(false);
        expect(truthy([0])).toBe(true);
        expect(truthy({})).toBe(false);
        expect(evaluate("list", scope)).toEqual([1, 2, 3]);
    });
});

describe("functions", () => {
    it("joins, cuts and searches text", () => {
        expect(evaluate('concat(a, " ", b, "!")', scope)).toBe("Hello world!");
        expect(evaluate("upper(a)", scope)).toBe("HELLO");
        expect(evaluate('contains(mail.subject, "invoice")', scope)).toBe(true);
        expect(evaluate('split("a,b,c", ",")', scope)).toEqual(["a", "b", "c"]);
        expect(evaluate('join(list, "-")', scope)).toBe("1-2-3");
    });

    it("reaches into objects and lists", () => {
        expect(evaluate("mail.subject", scope)).toBe("Invoice 42");
        expect(evaluate("list[1]", scope)).toBe(2);
        expect(evaluate("first(list)", scope)).toBe(1);
        expect(evaluate('mail["from"]', scope)).toBe("billing@example.com");
    });

    it("formats a date the way the presets do", () => {
        expect(evaluate('format(date("2026-08-20T10:30:00"), "YYYY-MM-DD")', {})).toBe("2026-08-20");
        expect(evaluate('format(date("2026-08-20T10:30:00"), "dddd, DD MMMM YYYY")', {})).toBe(
            "Thursday, 20 August 2026"
        );
    });

    it("formats in local time, because 'the day it arrived' is a local question", () => {
        // A mail at 23:30 belongs to that evening's document, not to tomorrow's.
        const late = new Date(2026, 7, 20, 23, 30);
        expect(formatDate(late, "YYYY-MM-DD")).toBe("2026-08-20");
    });

    it("moves dates by whole days", () => {
        expect(evaluate('format(addDays(date("2026-08-20"), 1), "YYYY-MM-DD")', {})).toBe("2026-08-21");
    });

    it("takes the first thing that is not empty", () => {
        expect(evaluate('coalesce(empty, nothing, b, "fallback")', scope)).toBe("world");
    });
});

describe("a missing input is empty, not an error", () => {
    it("resolves an unwired port to null", () => {
        // A canvas being drawn on has half-wired nodes all the time. An expression that threw would
        // make the node unconfigurable until the last wire was drawn.
        expect(evaluate("missing", scope)).toBeNull();
        expect(evaluate('concat("x", missing)', scope)).toBe("x");
    });
});

describe("the evaluator cannot reach the host", () => {
    it("has no globals", () => {
        expect(() => evaluate("process", {})).not.toThrow();
        expect(evaluate("process", {})).toBeNull();
        expect(() => evaluate("require('fs')", {})).toThrow(ExpressionError);
        expect(() => evaluate("globalThis.process.exit(1)", {})).toThrow(ExpressionError);
    });

    it("does not walk a prototype chain", () => {
        // `constructor` is the classic route from a value to `Function`, and it has to answer null
        // rather than a callable.
        expect(evaluate("a.constructor", scope)).toBeNull();
        expect(evaluate("a.__proto__", scope)).toBeNull();
        expect(evaluate("mail.toString", scope)).toBeNull();
        expect(() => evaluate('a.constructor("return 1")()', scope)).toThrow(ExpressionError);
    });

    it("refuses a function it does not define", () => {
        expect(() => evaluate("fetch('http://example.com')", {})).toThrow(/no function called fetch/i);
    });

    it("bounds what one expression may produce", () => {
        // Repeated doubling is the cheapest way to turn one expression into an outage: twenty nested
        // `concat`s over a kilobyte is a megabyte. The cap has to bite on the way up rather than on
        // the result, which it does — the seventh doubling is what throws, so the peak held in
        // memory is a hundred kilobytes and not the megabytes the expression asked for.
        expect(() => evaluate('concat("x", "x")', {})).not.toThrow();
        const doubling = (depth: number): string =>
            depth === 0 ? "s" : `concat(${doubling(depth - 1)}, ${doubling(depth - 1)})`;
        expect(() => evaluate(doubling(10), { s: "x".repeat(1000) })).toThrow(ExpressionError);
        // And the same bound on `+`, which is the other way to build a string.
        expect(() => evaluate(Array.from({ length: 200 }, () => "s").join(" + "), { s: "x".repeat(1000) })).toThrow(
            ExpressionError
        );
    });

    it("refuses an expression that nests past the limit", () => {
        expect(() => evaluate("(".repeat(80) + "1" + ")".repeat(80), {})).toThrow(/nests too deeply/i);
    });
});

describe("the canvas's error messages", () => {
    it("names the position of what it could not read", () => {
        try {
            evaluate('concat("a"', {});
            expect.unreachable("should have thrown");
        } catch (error) {
            expect(error).toBeInstanceOf(ExpressionError);
            expect((error as ExpressionError).position).toBeGreaterThan(0);
        }
    });

    it("checks without running", () => {
        expect(checkExpression('concat(a, " ", b)')).toBeUndefined();
        expect(checkExpression("")).toBeUndefined();
        expect(checkExpression("a +")).toBeDefined();
        expect(checkExpression('"unterminated')).toMatch(/never closed/i);
    });
});

describe("the presets parse", () => {
    it.each(transformPresets)("$id", (preset) => {
        // A preset that does not parse is a node the picker offers and the runner refuses.
        expect(checkExpression(preset.expression)).toBeUndefined();
    });
});
