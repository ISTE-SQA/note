import { RocketChatSource } from "../service/rocketchat.js";
import { messageFromFrame, picturesOf, readCustomEmoji } from "../service/rocketchat/wire.js";
import { previewFor, readSettings } from "../service/source.js";
import { readPictures, smallerRendition, sniffImage, pictureName, pictureLabel } from "../src/lib/pictures.js";
import { readBlocks } from "../src/lib/uikit.js";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Pictures a message shows from somewhere else — what a Giphy integration posts, a pasted link to a
 * GIF, an app's image block — read out of RocketChat's message, and fetched by the service because the
 * browser may not (`img-src 'self'`). The shapes are what RocketChat 8.8.1 stored for messages posted
 * through `chat.sendMessage` on the test server on 2026-10-23.
 */

const GIPHY = "https://media.giphy.com/media/JIX9t2j0ZTN9S/giphy.gif";

/** A message document as the REST API and the socket hand it over. */
function raw(extra: Record<string, unknown>): Record<string, unknown> {
    return { _id: "m1", ts: "2026-10-23T21:00:00.000Z", msg: "", u: { _id: "u1", username: "anna" }, ...extra };
}

describe("finding the pictures in a message", () => {
    it("reads a Giphy attachment: its address, its title and its size", () => {
        const message = messageFromFrame(
            raw({
                attachments: [
                    {
                        title: "/giphy cat",
                        title_link: "https://giphy.com/gifs/JIX9t2j0ZTN9S",
                        image_url: GIPHY,
                        image_type: "image/gif",
                        image_dimensions: { width: 480, height: 270 }
                    }
                ]
            })
        );
        expect(message?.pictures).toEqual([{ url: GIPHY, title: "/giphy cat", width: 480, height: 270 }]);
        expect(previewFor(message!).lastText).toBe("/giphy cat");
    });

    it("leaves an upload's own attachment and a quote's to the readers that already handle them", () => {
        const message = messageFromFrame(
            raw({
                file: { _id: "f1", name: "shot.png", type: "image/png" },
                attachments: [
                    { type: "file", title: "shot.png", image_url: "/file-upload/f1/shot.png", image_type: "image/png" },
                    { message_link: "http://chat.test/channel/general?msg=q1", text: "quoted", image_url: GIPHY }
                ]
            })
        );
        expect(message?.pictures).toBeUndefined();
    });

    it("takes a link the server read as a picture, or one named like a picture before it has", () => {
        const pictures = picturesOf({
            urls: [
                { url: "https://media.giphy.com/media/x/giphy-downsized.gif", headers: { contentType: "image/gif" } },
                { url: "https://example.com/cat", headers: { contentType: "image/webp" } },
                { url: "https://example.com/photo.JPG" },
                { url: "https://example.com/page", headers: { contentType: "text/html; charset=utf-8" } },
                { url: "https://example.com/page.png", headers: { contentType: "text/html" } }
            ]
        });
        expect(pictures.map((picture) => picture.url)).toEqual([
            "https://media.giphy.com/media/x/giphy-downsized.gif",
            "https://example.com/cat",
            "https://example.com/photo.JPG"
        ]);
    });

    it("takes an app's image block, and each address once, and no more than four", () => {
        const blocks = readBlocks([{ type: "image", imageUrl: GIPHY, altText: "a cat", appId: "giphy" }]);
        const pictures = picturesOf(
            {
                attachments: [{ image_url: GIPHY }],
                urls: ["a", "b", "c", "d", "e"].map((name) => ({ url: `https://example.com/${name}.gif` }))
            },
            blocks
        );
        expect(pictures.map((picture) => picture.url)).toEqual([
            GIPHY,
            "https://example.com/a.gif",
            "https://example.com/b.gif",
            "https://example.com/c.gif"
        ]);
        expect(picturesOf({}, blocks)).toEqual([{ url: GIPHY, title: "a cat" }]);
    });

    it("refuses an address that is neither the web nor a path on the server", () => {
        const pictures = picturesOf({
            attachments: [
                { image_url: "javascript:alert(1)" },
                { image_url: "//evil.example/x.gif" },
                { image_url: "data:image/gif;base64,R0lG" },
                { image_url: "/api/apps/public/abc/cat.gif" }
            ]
        });
        expect(pictures.map((picture) => picture.url)).toEqual(["/api/apps/public/abc/cat.gif"]);
    });

    it("reads stored pictures back defensively, and drops a size that is only half there", () => {
        expect(
            readPictures([
                { url: GIPHY, width: 10, height: 20, title: "t" },
                { url: GIPHY, width: 10 },
                { url: "ftp://x/y.gif" },
                null,
                "nope"
            ])
        ).toEqual([{ url: GIPHY, title: "t", width: 10, height: 20 }, { url: GIPHY }]);
        expect(readPictures(undefined)).toEqual([]);
    });
});

describe("what a picture is, from its bytes", () => {
    it("reads a GIF's, a PNG's, a JPEG's and a WebP's type and size", () => {
        expect(sniffImage(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0xe0, 0x01, 0x0e, 0x01]))).toEqual({
            contentType: "image/gif",
            width: 480,
            height: 270
        });
        const png = new Uint8Array(24);
        png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
        png.set([0, 0, 0x02, 0x80, 0, 0, 0x01, 0xe0], 16);
        expect(sniffImage(png)).toEqual({ contentType: "image/png", width: 640, height: 480 });
        // SOI, an APP0 segment of 16 bytes, then a baseline start-of-frame: 8 bits, 200 high, 300 wide.
        const jpeg = new Uint8Array([
            0xff,
            0xd8,
            0xff,
            0xe0,
            0x00,
            0x10,
            ...new Array(14).fill(0),
            0xff,
            0xc0,
            0x00,
            0x11,
            0x08,
            0x00,
            0xc8,
            0x01,
            0x2c,
            0x03
        ]);
        expect(sniffImage(jpeg)).toEqual({ contentType: "image/jpeg", width: 300, height: 200 });
        const webp = new Uint8Array(30);
        webp.set([..."RIFF"].map((c) => c.charCodeAt(0)));
        webp.set(
            [..."WEBPVP8X"].map((c) => c.charCodeAt(0)),
            8
        );
        webp.set([99, 0, 0, 49, 0, 0], 24);
        expect(sniffImage(webp)).toEqual({ contentType: "image/webp", width: 100, height: 50 });
    });

    it("refuses what is not a picture, whatever it was labelled", () => {
        expect(sniffImage(new TextEncoder().encode("<!doctype html><title>404</title>"))).toBeUndefined();
        expect(sniffImage(new Uint8Array())).toBeUndefined();
    });

    it("knows Giphy's smaller rendition, and nobody else's", () => {
        expect(smallerRendition("https://media2.giphy.com/media/v1.Y2lk/abc/giphy.gif?cid=1&rid=giphy.gif")).toBe(
            "https://media2.giphy.com/media/v1.Y2lk/abc/giphy-downsized.gif?cid=1&rid=giphy.gif"
        );
        expect(smallerRendition("https://media.giphy.com/media/abc/200.gif")).toBeUndefined();
        expect(smallerRendition("https://example.com/giphy.gif")).toBeUndefined();
    });

    it("names a picture after its address, or after what it is", () => {
        expect(pictureName("https://media.giphy.com/media/abc/giphy.gif", "image/gif")).toBe("giphy.gif");
        expect(pictureName("https://example.com/cat", "image/jpeg")).toBe("cat.jpg");
        expect(pictureLabel({ url: GIPHY })).toBe("GIF");
        expect(pictureLabel({ url: "https://example.com/a.png" })).toBe("Picture");
    });
});

/** A fake chat server: a login, and whatever `answer` says for every other address. */
function stub(answer: (url: string, init?: RequestInit) => Response): { urls: string[]; headers: Headers[] } {
    const urls: string[] = [];
    const headers: Headers[] = [];
    vi.stubGlobal("fetch", (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/v1/login")) {
            return new Response(
                JSON.stringify({ data: { userId: "u1", authToken: "session", me: { username: "anna" } } })
            );
        }
        urls.push(url);
        headers.push(new Headers(init?.headers));
        return answer(url, init);
    }) as unknown as typeof fetch);
    return { urls, headers };
}

function source(): RocketChatSource {
    return new RocketChatSource(
        readSettings({ url: "http://chat.test", auth: "password", username: "anna" }, { password: "x" })
    );
}

const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 2, 0, 1, 0, 0]);

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("fetching a picture", () => {
    it("asks the chat server for a path on it, with the session", async () => {
        const seen = stub(() => new Response(GIF, { headers: { "content-type": "image/jpeg" } }));
        const picture = await source().fetchPicture("/api/apps/public/abc/cat.gif");
        expect(seen.urls).toEqual(["http://chat.test/api/apps/public/abc/cat.gif"]);
        expect(seen.headers[0]?.get("x-auth-token")).toBe("session");
        // Typed from the bytes, not from the header.
        expect(picture).toMatchObject({ contentType: "image/gif", filename: "cat.gif" });
    });

    it("asks anywhere else without the session, and takes Giphy's smaller GIF when the original is too big", async () => {
        const seen = stub((url) =>
            url.endsWith("/giphy.gif")
                ? new Response(GIF, { headers: { "content-length": String(64 * 1024 * 1024) } })
                : new Response(GIF)
        );
        // A public address by number, so the guard has nothing to resolve.
        const picture = await source().fetchPicture("http://151.101.2.1/media/abc/giphy.gif");
        // Not Giphy by name, so there is no smaller one to ask for.
        expect(picture).toBeUndefined();
        expect(seen.headers[0]?.get("x-auth-token")).toBeNull();
    });

    it("refuses a page that is not a picture, and an address inside the network", async () => {
        stub(() => new Response("<html>nope</html>", { headers: { "content-type": "image/gif" } }));
        expect(await source().fetchPicture("http://151.101.2.1/x.gif")).toBeUndefined();
        await expect(source().fetchPicture("http://10.0.0.8/x.gif")).rejects.toThrow();
    });
});

describe("reading the server's custom emoji", () => {
    it("lists them, aliases in either of RocketChat's shapes, and the ids of the deleted ones", async () => {
        const seen = stub(
            () =>
                new Response(
                    JSON.stringify({
                        emojis: {
                            update: [
                                {
                                    _id: "e1",
                                    name: "partyparrot",
                                    aliases: ["parrot"],
                                    extension: "gif",
                                    _updatedAt: "2026-10-23T21:19:35.331Z"
                                },
                                { _id: "e2", name: "shipit", aliases: "squirrel, shipit", extension: "png" },
                                { _id: "e3", name: "", extension: "png" }
                            ],
                            remove: [{ _id: "e9" }]
                        },
                        success: true
                    })
                )
        );
        const listed = await source().listCustomEmoji("2026-10-01T00:00:00.000Z");
        expect(seen.urls[0]).toBe(
            "http://chat.test/api/v1/emoji-custom.list?updatedSince=2026-10-01T00%3A00%3A00.000Z"
        );
        expect(listed).toEqual({
            update: [
                {
                    id: "e1",
                    name: "partyparrot",
                    aliases: ["parrot"],
                    extension: "gif",
                    updatedAt: "2026-10-23T21:19:35.331Z"
                },
                { id: "e2", name: "shipit", aliases: ["squirrel"], extension: "png", updatedAt: "" }
            ],
            remove: ["e9"]
        });
    });

    it("fetches one from the address RocketChat's client draws it from, typed from its bytes", async () => {
        const seen = stub(() => new Response(GIF, { headers: { "content-type": "image/jpeg" } }));
        const picture = await source().fetchCustomEmoji(
            readCustomEmoji({ _id: "e1", name: "party parrot", extension: "gif" })!
        );
        expect(seen.urls).toEqual(["http://chat.test/emoji-custom/party%20parrot.gif"]);
        expect(picture?.contentType).toBe("image/gif");
    });
});
