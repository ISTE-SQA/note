import { describe, expect, it } from "vitest";
import { wikiPrefix, wikiTarget } from "../src/lib/links";

describe("a link to a connected wiki", () => {
    const base = "https://wiki.example.org/w";

    it("claims the wiki's origin", () => {
        expect(wikiPrefix(base)).toBe("https://wiki.example.org/");
        expect(wikiPrefix("not a url")).toBeUndefined();
    });

    it("reads a title from each of MediaWiki's spellings of an article", () => {
        expect(wikiTarget(base, "https://wiki.example.org/w/index.php/Export_pipeline")).toEqual({
            title: "Export pipeline"
        });
        expect(wikiTarget(base, "https://wiki.example.org/wiki/Export_pipeline#Steps")).toEqual({
            title: "Export pipeline"
        });
        expect(wikiTarget(base, "https://wiki.example.org/w/index.php?title=Caf%C3%A9_list")).toEqual({
            title: "Café list"
        });
        expect(wikiTarget(base, "https://wiki.example.org/w/index.php?title=Plan&action=view")).toEqual({
            title: "Plan"
        });
        expect(wikiTarget(base, "https://wiki.example.org/wiki/Team/Onboarding")).toEqual({
            title: "Team/Onboarding"
        });
    });

    it("opens the wiki itself for its bare address", () => {
        expect(wikiTarget(base, "https://wiki.example.org/")).toEqual({ mainPage: true });
        expect(wikiTarget(base, "https://wiki.example.org/w")).toEqual({ mainPage: true });
    });

    it("leaves everything that is not an article to the browser", () => {
        expect(wikiTarget(base, "https://other.example.org/wiki/Export_pipeline")).toBeUndefined();
        expect(wikiTarget(base, "https://wiki.example.org/w/index.php?title=Plan&action=edit")).toBeUndefined();
        expect(wikiTarget(base, "https://wiki.example.org/w/index.php?title=Plan&oldid=12")).toBeUndefined();
        expect(wikiTarget(base, "https://wiki.example.org/wiki/Special:RecentChanges")).toBeUndefined();
        expect(wikiTarget(base, "https://wiki.example.org/images/a/ab/Logo.png")).toBeUndefined();
    });
});
