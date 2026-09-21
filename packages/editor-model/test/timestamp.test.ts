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

    // RocketChat's shape per letter, in the locale's spelling — the same `Intl` every date here uses.
    it("formats each letter in the locale's own conventions", () => {
        const local = new Date(2026, 8, 21, 15, 4, 5).getTime();
        const now = local;
        expect(formatTimestamp(local, "t", now, "en-US")).toBe("3:04 PM");
        expect(formatTimestamp(local, "T", now, "en-US")).toBe("3:04:05 PM");
        expect(formatTimestamp(local, "d", now, "en-US")).toBe("9/21/26");
        expect(formatTimestamp(local, "f", now, "en-US")).toBe("Monday, September 21, 2026 at 3:04 PM");

        expect(formatTimestamp(local, "t", now, "de-DE")).toBe("15:04");
        expect(formatTimestamp(local, "D", now, "de-DE")).toBe("21.09.26, 15:04");
        expect(formatTimestamp(local, "F", now, "de-DE")).toBe("Montag, 21. September 2026 um 15:04:05");

        // What the desktop app hands the shell for an English app on a German, 24-hour system.
        expect(formatTimestamp(local, "t", now, "en-DE-u-hc-h23")).toBe("15:04");
        expect(formatTimestamp(local, "d", now, "en-DE")).toBe("21/09/2026");

        expect(formatTimestamp(local + 2 * 3_600_000, "R", now, "en")).toBe("in 2 hours");
        expect(formatTimestamp(local + 2 * 3_600_000, "R", now, "de")).toBe("in 2 Stunden");
    });

    // The shell sets the system's clock by replacing the default `Intl.DateTimeFormat` at startup
    // (`packages/client/src/lib/system-clock.ts`), after this module has long been imported.
    it("follows a default locale installed after import, as the shell installs one", () => {
        const local = new Date(2026, 8, 21, 15, 4, 5).getTime();
        const Native = Intl.DateTimeFormat;
        const Patched = function DateTimeFormat(locales?: string, options?: Intl.DateTimeFormatOptions) {
            return new Native(locales ?? "en-US-u-hc-h23", options);
        } as unknown as typeof Intl.DateTimeFormat;
        Intl.DateTimeFormat = Patched;
        try {
            expect(formatTimestamp(local, "t")).toBe("15:04");
        } finally {
            Intl.DateTimeFormat = Native;
        }
    });

    it("writes what RocketChat's picker writes, and reads it back", () => {
        expect(timestampMarkup(TIME, "f")).toBe("<t:2026-09-21T13:00:00.000+00:00:f>");
        expect(matchTimestamp(timestampMarkup(TIME, "f"))).toMatchObject({ time: TIME, format: "f" });
    });
});
