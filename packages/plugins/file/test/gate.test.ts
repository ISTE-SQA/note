import { drawsUnvouched, videoPreload } from "../src/lib/gate";
import { describe, expect, it } from "vitest";

/**
 * The safety gate (§3.4): which files are drawn although nobody vouched for them, and how little of a
 * video is read before its play button is pressed.
 */

describe("drawsUnvouched", () => {
    it("draws a video in a page as well as in its own pane: the play button is the asking", () => {
        expect(drawsUnvouched("video", "embed")).toBe(true);
        expect(drawsUnvouched("video", "full")).toBe(true);
    });

    it("draws a picture only in its own pane", () => {
        expect(drawsUnvouched("image", "full")).toBe(true);
        expect(drawsUnvouched("image", "embed")).toBe(false);
    });

    it("draws a text file only in its own pane", () => {
        expect(drawsUnvouched("text", "full")).toBe(true);
        expect(drawsUnvouched("text", "embed")).toBe(false);
        expect(drawsUnvouched("text", "sidebar")).toBe(false);
    });

    it("keeps a document format behind the gate everywhere", () => {
        for (const kind of ["pdf", "office", "other"] as const) {
            expect(drawsUnvouched(kind, "full")).toBe(false);
            expect(drawsUnvouched(kind, "embed")).toBe(false);
        }
    });

    it("draws nothing in a sidebar row", () => {
        expect(drawsUnvouched("video", "sidebar")).toBe(false);
        expect(drawsUnvouched("image", "sidebar")).toBe(false);
    });
});

describe("videoPreload", () => {
    it("reads a vouched video's header ahead of play, wherever it is", () => {
        expect(videoPreload(true, "embed")).toBe("metadata");
        expect(videoPreload(true, "full")).toBe("metadata");
    });

    it("reads nothing of an unvouched video in a page until play is pressed", () => {
        expect(videoPreload(false, "embed")).toBe("none");
    });

    it("reads an unvouched video's header in its own pane, where opening it was the asking", () => {
        expect(videoPreload(false, "full")).toBe("metadata");
    });
});
