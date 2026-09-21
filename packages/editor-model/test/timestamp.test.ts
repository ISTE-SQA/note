import { describe, expect, it } from "vitest";
import { toAst } from "../src/ast.js";
import { astToHtml } from "../src/html.js";
import { toPlainText } from "../src/text.js";
import { formatTimestamp, matchTimestamp, timestampMarkup } from "../src/timestamp.js";

/** 2026-09-21T13:00:00Z. */
const SECONDS = 1789995600;
const TIME = SECONDS * 1000;

describe("timestamps", () => {
    // Every form `@rocket.chat/message-parser`'s `TimestampRules` reads, and nothing it does not.
    it("reads RocketChat's forms", () => {
        expect(matchTimestamp(`<t:${SECONDS}:R>`)).toEqual({ to: 16, time: TIME, format: "R" });
        expect(matchTimestamp("<t:2026-09-21T15:00:00.000+02:00:f>")?.time).toBe(TIME);
        expect(matchTimestamp("<t:2026-09-21T13:00:00+00:00:d>")?.time).toBe(TIME);
        const now = new Date("2026-09-21T08:00:00Z");
        expect(matchTimestamp("<t:15:00+02:00:t>", 0, now)?.time).toBe(TIME);
        expect(matchTimestamp("<t:13:00:00+00:00>", 0, now)?.time).toBe(TIME);
    });

    it("defaults the format to a short time, as RocketChat does", () => {
        expect(matchTimestamp(`<t:${SECONDS}>`)?.format).toBe("t");
    });

    it("leaves what RocketChat would not read as text", () => {
        for (const text of [
            "<t:12345:R>",
            `<t:${SECONDS}:x>`,
            "<t:2026-09-21T13:00:00Z:f>",
            `<t:${SECONDS}:R`,
            "<t:now:R>",
            "<t:2026-19-41T13:00:00+00:00:f>"
        ]) {
            expect(matchTimestamp(text), text).toBeNull();
            expect(toPlainText(text), text).toBe(text);
        }
    });

    it("parses as a node in a paragraph, and an escaped one stays text", () => {
        const [paragraph] = toAst(`Standup <t:${SECONDS}:R> sharp`).blocks;
        expect(paragraph).toMatchObject({
            kind: "paragraph",
            children: [
                { kind: "text", value: "Standup " },
                { kind: "timestamp", time: TIME, format: "R", from: 8, to: 24 },
                { kind: "text", value: " sharp" }
            ]
        });
        expect(toPlainText(`\\<t:${SECONDS}:R>`)).toBe(`<t:${SECONDS}:R>`);
    });

    it("is text inside code", () => {
        expect(toPlainText(`\`<t:${SECONDS}:R>\``)).toBe(`<t:${SECONDS}:R>`);
    });

    it("is ISO in the text projection and a <time> in html", () => {
        expect(toPlainText(`at <t:${SECONDS}:t>`)).toBe("at 2026-09-21T13:00:00.000Z");
        expect(astToHtml(toAst(`<t:${SECONDS}:R>`))).toContain('<time datetime="2026-09-21T13:00:00.000Z">');
    });

    // gazzodown's patterns: date-fns with no locale, so American English whatever the reader speaks.
    it("formats with gazzodown's date-fns patterns", () => {
        const local = new Date(2026, 8, 21, 15, 4, 5).getTime();
        expect(formatTimestamp(local, "t")).toBe("3:04 PM");
        expect(formatTimestamp(local, "T")).toBe("3:04:05 PM");
        expect(formatTimestamp(local, "d")).toBe("09/21/2026");
        expect(formatTimestamp(local, "D")).toBe("09/21/2026, 3:04 PM");
        expect(formatTimestamp(local, "f")).toBe("Monday, September 21st, 2026 3:04 PM");
        expect(formatTimestamp(local, "F")).toBe("Monday, September 21st, 2026 3:04:05 PM");
        expect(formatTimestamp(local + 2 * 3_600_000, "R", local, "en")).toBe("in 2 hours");
    });

    it("writes what RocketChat's picker writes, and reads it back", () => {
        expect(timestampMarkup(TIME, "f")).toBe("<t:2026-09-21T13:00:00.000+00:00:f>");
        expect(matchTimestamp(timestampMarkup(TIME, "f"))).toMatchObject({ time: TIME, format: "f" });
    });
});
