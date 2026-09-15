import { ALL_EMOJI, EMOJI_SECTIONS, emojiFor, searchEmoji } from "../src/lib/emoji.js";
import { emojiNamed } from "@note/editor-model";
import { describe, expect, it } from "vitest";

/**
 * The reaction table.
 *
 * Whether the *names* are right is not a question this file can answer — the server is the authority
 * and `scratchpad/emojicheck.mjs` asks it, by reacting with all 162 of them and reporting refusals
 * (four were wrong when it was first run: `:melting_face:`, `:crossed_fingers:`, `:moon:`, `:car:`).
 * What is testable here is the shape of the table and the search over it.
 */

describe("the reaction table", () => {
    it("names every emoji the way the wire does, with its colons", () => {
        for (const emoji of ALL_EMOJI) {
            expect(emoji.shortcode).toMatch(/^:[a-z0-9_+-]+:$/);
            expect(emoji.char.length).toBeGreaterThan(0);
        }
    });

    it("has no duplicates, which would be two buttons doing the same thing", () => {
        const names = ALL_EMOJI.map((emoji) => emoji.shortcode);
        expect(new Set(names).size).toBe(names.length);
    });

    // The picker's names were each accepted by a real RocketChat; the document dialect's table is
    // JoyPixels' list. If the two ever disagree, `:shortcode:` in a document means something other
    // than what a reaction does. Found three pictures the picker had guessed: `:calendar:` is 📆,
    // `:train:` 🚋 and `:beach_umbrella:` ⛱️ in RocketChat's own set.
    it("agrees with the document dialect's table about every name and character", () => {
        // Accepted by the RocketChat it was checked against, and gone from emoji-toolkit 11.
        const olderThanTheTable = new Set([":iphone:"]);
        for (const emoji of ALL_EMOJI.filter((entry) => !olderThanTheTable.has(entry.shortcode))) {
            const known = emojiNamed(emoji.shortcode);
            expect(known, emoji.shortcode).toBeDefined();
            expect(known!.char.replace(/️/g, ""), emoji.shortcode).toBe(emoji.char.replace(/️/g, ""));
        }
    });

    it("draws a reaction the picker does not list", () => {
        expect(emojiFor(":piñata:")?.char).toBe("🪅");
        expect(emojiFor(":definitely_not_one:")).toBeUndefined();
    });

    it("puts the ones people press first", () => {
        expect(EMOJI_SECTIONS[0]!.title).toBe("Reactions");
        expect(EMOJI_SECTIONS[0]!.emoji[0]!.shortcode).toBe(":thumbsup:");
    });
});

describe("looking one up", () => {
    it("finds it by the name RocketChat sends", () => {
        expect(emojiFor(":fire:")?.char).toBe("🔥");
    });

    it("tolerates missing colons, because not every source includes them", () => {
        expect(emojiFor("fire")?.char).toBe("🔥");
        expect(emojiFor(" :fire: ")?.char).toBe("🔥");
    });

    it("says nothing about an emoji it does not have, rather than guessing", () => {
        expect(emojiFor(":a_custom_thing:")).toBeUndefined();
    });
});

describe("searching", () => {
    it("gives back everything when nothing is typed", () => {
        expect(searchEmoji("")).toHaveLength(EMOJI_SECTIONS.length);
    });

    it("matches the name", () => {
        const found = searchEmoji("rocket").flatMap((section) => section.emoji);
        expect(found.map((emoji) => emoji.shortcode)).toContain(":rocket:");
    });

    it("matches the keywords, which is the whole point of having them", () => {
        // Nobody looking for ✅ types "white check mark".
        const found = searchEmoji("done").flatMap((section) => section.emoji);
        expect(found.map((emoji) => emoji.shortcode)).toContain(":white_check_mark:");
        expect(
            searchEmoji("ship")
                .flatMap((s) => s.emoji)
                .map((e) => e.shortcode)
        ).toContain(":rocket:");
    });

    it("ignores the colons somebody types out of habit", () => {
        expect(
            searchEmoji(":tada:")
                .flatMap((s) => s.emoji)
                .map((e) => e.shortcode)
        ).toContain(":tada:");
    });

    it("drops sections with nothing left in them, rather than leaving empty headings", () => {
        for (const section of searchEmoji("rocket")) {
            expect(section.emoji.length).toBeGreaterThan(0);
        }
    });

    it("finds nothing for nonsense, and says so by being empty", () => {
        expect(searchEmoji("qzxwv")).toEqual([]);
    });
});
