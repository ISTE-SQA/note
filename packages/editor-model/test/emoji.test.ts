import { describe, expect, it } from "vitest";
import { toAst } from "../src/ast.js";
import { emojiNamed, pickerEmoji, replaceShortcodes, searchEmoji } from "../src/emoji.js";
import { astToHtml } from "../src/html.js";
import { deriveTitle, toPlainText } from "../src/text.js";

describe("emoji shortcodes", () => {
    it("parses a known shortcode as an emoji node", () => {
        const [paragraph] = toAst("Shipped :tada: today").blocks;
        expect(paragraph).toMatchObject({
            kind: "paragraph",
            children: [
                { kind: "text", value: "Shipped " },
                { kind: "emoji", name: "tada", char: "🎉", from: 8, to: 14 },
                { kind: "text", value: " today" }
            ]
        });
    });

    // The names RocketChat sends are JoyPixels'; GitHub's spellings are their alternates, and reading
    // them keeps a pasted GitHub comment an emoji. The node carries the canonical name either way.
    it("reads an alternate name and calls it by the canonical one", () => {
        expect(emojiNamed("+1")?.name).toBe("thumbsup");
        expect(emojiNamed(":slightly_smiling_face:")?.name).toBe("slight_smile");
        const [paragraph] = toAst(":+1:").blocks;
        expect(paragraph).toMatchObject({ children: [{ kind: "emoji", name: "thumbsup", char: "👍" }] });
    });

    it("leaves unknown names, timestamps and code as they are", () => {
        expect(toPlainText("a :notanemoji: b")).toBe("a :notanemoji: b");
        expect(toPlainText("at 12:30:45")).toBe("at 12:30:45");
        expect(toPlainText("`:tada:`")).toBe(":tada:");
        expect(toPlainText("```\n:tada:\n```")).toBe(":tada:");
    });

    it("does not let a name's underscores become emphasis", () => {
        expect(toPlainText(":white_check_mark: done :white_check_mark:")).toBe("✅ done ✅");
    });

    it("projects to the character in text, titles and html", () => {
        expect(toPlainText("Launch :rocket:")).toBe("Launch 🚀");
        expect(deriveTitle("# :rocket: Launch plan")).toBe("🚀 Launch plan");
        expect(astToHtml(toAst("**Yes** :100:"))).toBe("<p><strong>Yes</strong> 💯</p>");
    });

    it("replaces shortcodes in plain text", () => {
        expect(replaceShortcodes("hi :wave: at 10:30: bye :nope: :+1:")).toBe("hi 👋 at 10:30: bye :nope: 👍");
        expect(replaceShortcodes(":smile::smile:")).toBe("😄😄");
    });
});

describe("searchEmoji", () => {
    it("ranks a name that starts with the query first", () => {
        expect(searchEmoji("thumb")[0]?.name).toBe("thumbsup");
        expect(searchEmoji("tada")[0]?.name).toBe("tada");
    });

    it("finds by alternate name and by keyword", () => {
        expect(searchEmoji("+1")[0]?.name).toBe("thumbsup");
        expect(searchEmoji("celebration").map((emoji) => emoji.name)).toContain("tada");
    });

    it("leaves skin tones out unless asked for", () => {
        expect(searchEmoji("thumbsup").some((emoji) => emoji.name.includes("_tone"))).toBe(false);
        expect(searchEmoji("thumbsup_tone").length).toBe(5);
    });

    it("stops at the limit", () => {
        expect(searchEmoji("a", 10)).toHaveLength(10);
    });
});

describe("pickerEmoji", () => {
    it("lays out every emoji in JoyPixels' order, without the skin-tone variants", () => {
        const all = pickerEmoji();
        expect(all[0]?.name).toBe("grinning");
        expect(all.some((emoji) => emoji.name === "thumbsup")).toBe(true);
        expect(all.some((emoji) => /_tone[1-5]$/.test(emoji.name))).toBe(false);
    });
});
