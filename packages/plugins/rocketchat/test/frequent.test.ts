// @vitest-environment jsdom
//
// jsdom for `localStorage`, which is where this lives and the whole of what it is: a fact about one
// machine, kept the way the chat plugin keeps an unsent prompt.

import { SHOWN, frequentReactions, rememberReaction } from "../src/lib/frequent";
import { beforeEach, describe, expect, it, vi } from "vitest";

const codes = (): string[] => frequentReactions().map((emoji) => emoji.shortcode);

beforeEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
});

describe("the reactions somebody actually uses", () => {
    it("offers nothing until something has been picked", () => {
        expect(frequentReactions()).toEqual([]);
    });

    it("puts what was just picked in front of what was picked before", () => {
        rememberReaction(":thumbsup:");
        rememberReaction(":tada:");

        expect(codes().slice(0, 2)).toEqual([":tada:", ":thumbsup:"]);
    });

    it("keeps what is used constantly above what was used once, however recently", () => {
        // The half of this that recency alone gets wrong: the emoji somebody reaches for forty times
        // a day must not fall off the row because they tried three others this afternoon.
        for (let round = 0; round < 20; round += 1) {
            rememberReaction(":thumbsup:");
        }
        rememberReaction(":eyes:");
        rememberReaction(":rocket:");
        rememberReaction(":tada:");

        expect(codes()[0]).toBe(":thumbsup:");
    });

    it("lets a run of picks overtake something that has not been used in a long time", () => {
        // And the half frequency alone gets wrong: a face used ten times last year must not outrank
        // the one this conversation is about, for ever.
        for (let round = 0; round < 5; round += 1) {
            rememberReaction(":thumbsup:");
        }
        for (let round = 0; round < 40; round += 1) {
            rememberReaction(":eyes:");
        }

        expect(codes()[0]).toBe(":eyes:");
    });

    it("answers with emoji this build still knows, and no more than the row holds", () => {
        rememberReaction(":a-face-that-was-dropped:");
        rememberReaction(":thumbsup:");

        expect(codes()).toEqual([":thumbsup:"]);
        expect(frequentReactions().length).toBeLessThanOrEqual(SHOWN);
    });

    it("survives a store holding nonsense, and one that will not answer at all", () => {
        localStorage.setItem("note.rocketchat.reactions", "not json");
        expect(frequentReactions()).toEqual([]);

        localStorage.setItem("note.rocketchat.reactions", JSON.stringify({ ":thumbsup:": "lots" }));
        expect(frequentReactions()).toEqual([]);

        vi.stubGlobal("localStorage", {
            getItem: () => {
                throw new Error("this browser keeps nothing");
            },
            setItem: () => {
                throw new Error("this browser keeps nothing");
            }
        });
        expect(frequentReactions()).toEqual([]);
        expect(() => rememberReaction(":thumbsup:")).not.toThrow();
    });
});
