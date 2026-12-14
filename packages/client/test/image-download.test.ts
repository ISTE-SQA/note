// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { imageFileName, platformDownload } from "../src/lib/image-download";

/** The viewer's Download button (`ImagePreview.vue`): which route, and under what name. */
describe("downloading the picture the viewer shows", () => {
    it("streams a stored picture through the platform's own download", () => {
        expect(platformDownload("/api/blobs/b1/content?containerId=c1")).toBe(
            "/api/blobs/b1/content?containerId=c1&download=1"
        );
        expect(platformDownload(`${location.origin}/api/blobs/b1/content?containerId=c1`)).toBe(
            "/api/blobs/b1/content?containerId=c1&download=1"
        );
    });

    it("fetches anything else: a plugin's blob, a data URI, another route", () => {
        expect(platformDownload("blob:https://note.test/123")).toBeUndefined();
        expect(platformDownload("data:image/png;base64,AAAA")).toBeUndefined();
        expect(platformDownload("/api/plugins/mail/remote-image?u=x")).toBeUndefined();
        expect(platformDownload("https://elsewhere.test/api/blobs/b1/content")).toBeUndefined();
    });

    it("names the file by its caption when that is a file name, else by what its URL says", () => {
        expect(imageFileName({ src: "blob:x", caption: "Screenshot 2026-12-14.png" })).toBe(
            "Screenshot 2026-12-14.png"
        );
        expect(imageFileName({ src: "data:image/jpeg;base64,AA", caption: "Chris Lindqvist" })).toBe("image.jpg");
        expect(imageFileName({ src: "/media/photos/cat.webp" })).toBe("cat.webp");
        expect(imageFileName({ src: "data:image/gif;base64,AA", alt: "a/b:c.gif" })).toBe("a_b_c.gif");
        // A blob's type cannot be read without a fetch the CSP refuses; the browser names it by type.
        expect(imageFileName({ src: "blob:https://note.test/1", caption: "Chris Lindqvist" })).toBe("image");
    });
});
