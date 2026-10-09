import plugin from "../src/index";
import { isVideo, readFileConfig } from "../src/lib/config";
import { posterSize, posterTime } from "../src/lib/video";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * A video in a file container: recognised by its type or, failing that, its name; given a still
 * taken a moment in; and drawn in a page as a picture that moves.
 */

function container(config: Record<string, unknown> | null): Container {
    return {
        id: "01a0c115-c3ad-7eaa-b16b-97cd0ed5a649",
        type: "file",
        pluginId: "dev.note.file",
        parentId: "the-page",
        sortKey: "a",
        title: "clip.mp4",
        icon: null,
        color: null,
        ownerId: "me",
        config,
        linkTo: null,
        hasChildren: false,
        permission: "admin",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        deletedAt: null
    } as Container;
}

describe("what counts as a video", () => {
    it("is anything typed video/*, whatever its name", () => {
        expect(isVideo("video/mp4")).toBe(true);
        expect(isVideo("video/webm; codecs=vp9")).toBe(true);
        expect(isVideo("video/quicktime", "IMG_0042.MOV")).toBe(true);
    });

    it("is a file with no real type whose name says video, as a stranger's attachment often is", () => {
        expect(isVideo("application/octet-stream", "recording.webm")).toBe(true);
        expect(isVideo("", "holiday.MOV")).toBe(true);
    });

    it("is not a file whose type says it is something else, whatever it is called", () => {
        expect(isVideo("application/pdf", "slides.mp4")).toBe(false);
        expect(isVideo("audio/mpeg", "song.mp3")).toBe(false);
        expect(isVideo("application/octet-stream", "archive.zip")).toBe(false);
    });
});

describe("the still a video keeps", () => {
    it("is taken a tenth of the way in, never more than a second, so a fade-in is not black", () => {
        expect(posterTime(4)).toBeCloseTo(0.4);
        expect(posterTime(600)).toBe(1);
    });

    it("is taken at the start of a video with no known length", () => {
        expect(posterTime(Number.POSITIVE_INFINITY)).toBe(0);
        expect(posterTime(Number.NaN)).toBe(0);
        expect(posterTime(0)).toBe(0);
    });

    it("is the video's own size when that is small, and scaled to its longer side when not", () => {
        expect(posterSize(640, 360)).toEqual({ width: 640, height: 360 });
        expect(posterSize(3840, 2160)).toEqual({ width: 1280, height: 720 });
        expect(posterSize(1080, 1920)).toEqual({ width: 720, height: 1280 });
    });

    it("is read back from the config, and nothing is made up for a container without one", () => {
        const base = { blobId: "b", filename: "clip.mp4", contentType: "video/mp4", size: 10 };
        expect(readFileConfig(container({ ...base, posterBlobId: "p" }))?.posterBlobId).toBe("p");
        expect(readFileConfig(container(base))).not.toHaveProperty("posterBlobId");
        expect(readFileConfig(container({ ...base, posterBlobId: 7 }))).not.toHaveProperty("posterBlobId");
    });
});

describe("a video embedded in a page", () => {
    const file = plugin.containerTypes[0]!;
    const video = { blobId: "b", filename: "clip.webm", contentType: "video/webm", size: 10, width: 640, height: 360 };

    it("is drawn as a bare player at its own size where it was dropped, with its proportions kept", () => {
        expect(file.embedShape?.({ container: container(video), contained: true })).toEqual({
            chrome: "none",
            size: "natural",
            keepsAspect: true
        });
    });

    it("keeps the card when it lives somewhere else, like a picture does", () => {
        expect(file.embedShape?.({ container: container(video), contained: false })).toBeUndefined();
    });
});
