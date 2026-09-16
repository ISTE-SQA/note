import { RocketChatSource } from "../service/rocketchat.js";
import { readSettings } from "../service/source.js";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The two calls an attachment now costs.
 *
 * RocketChat 8.0.0 deleted `rooms.upload/:rid`, which had done the upload and the message in one
 * POST. Against a production 8.x every image a composer sent came back `404` — a bare one, from the
 * API router's catch-all, with no error body to say the route was gone rather than the room. Nothing
 * caught it because the compose file pins a 7.x server, where the endpoint still answers.
 *
 * So these are about the wire: which paths are called, in which order, what carries the bytes and
 * what carries the sentence — and that a confirm which fails says so differently from an upload that
 * never landed, because the first leaves bytes on the server and the second does not.
 */

afterEach(() => {
    vi.unstubAllGlobals();
});

interface Call {
    url: string;
    method: string;
    body: unknown;
}

function server(answer: (path: string) => Response): { calls: Call[]; fetch: typeof fetch } {
    const calls: Call[] = [];
    const fetcher = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/v1/login")) {
            return new Response(JSON.stringify({ data: { userId: "u1", authToken: "session" } }), { status: 200 });
        }
        calls.push({ url, method: init?.method ?? "GET", body: init?.body });
        return answer(new URL(url).pathname);
    }) as unknown as typeof fetch;
    return { calls, fetch: fetcher };
}

const source = (host: string): RocketChatSource =>
    new RocketChatSource(readSettings({ url: `http://${host}`, auth: "token" }, { token: "pat" }));

const picture = { filename: "plan.png", contentType: "image/png", content: new Uint8Array([1, 2, 3]) };

const stored = (): Response =>
    new Response(JSON.stringify({ success: true, file: { _id: "f1", url: "/file-upload/f1/plan.png" } }));
const posted = (): Response => new Response(JSON.stringify({ success: true, message: { _id: "m1" } }));

describe("sending a file", () => {
    it("uploads it, then posts it, and answers with the message it became", async () => {
        const stub = server((path) => (path.includes("rooms.media/") ? stored() : posted()));
        vi.stubGlobal("fetch", stub.fetch);

        await expect(source("ok.test").upload("GENERAL", picture, { markdown: "here it is" })).resolves.toBe("m1");

        expect(stub.calls.map((call) => new URL(call.url).pathname)).toEqual([
            "/api/v1/rooms.media/GENERAL",
            "/api/v1/rooms.mediaConfirm/GENERAL/f1"
        ]);
        expect(stub.calls.every((call) => call.method === "POST")).toBe(true);
    });

    it("sends the bytes as `file` and the sentence as the message's own `msg`, not as a caption", async () => {
        // `description` is the one field `rooms.mediaConfirm` keeps for itself — it becomes the file's
        // caption rather than the message. The composer's text is the message, as it was when this was
        // a `msg` form field on the endpoint that no longer exists.
        const stub = server((path) => (path.includes("rooms.media/") ? stored() : posted()));
        vi.stubGlobal("fetch", stub.fetch);

        await source("fields.test").upload("GENERAL", picture, { markdown: "here it is", threadId: "t9" });

        const form = stub.calls[0]!.body as FormData;
        expect(form.get("file")).toBeInstanceOf(Blob);
        expect((form.get("file") as File).name).toBe("plan.png");
        expect(JSON.parse(stub.calls[1]!.body as string)).toEqual({ msg: "here it is", tmid: "t9" });
    });

    it("posts a bare file when there is nothing to say about it", async () => {
        const stub = server((path) => (path.includes("rooms.media/") ? stored() : posted()));
        vi.stubGlobal("fetch", stub.fetch);

        await source("bare.test").upload("GENERAL", picture);

        expect(JSON.parse(stub.calls[1]!.body as string)).toEqual({});
    });

    it("repeats what the server said it disliked, rather than only the number", async () => {
        // The refusal this whole file exists for arrived as `404` and nothing else. A server that
        // means its answer says so — and `error-invalid-file-type` is the one a composer can act on.
        const stub = server(
            () =>
                new Response(JSON.stringify({ success: false, errorType: "error-invalid-file-type" }), { status: 400 })
        );
        vi.stubGlobal("fetch", stub.fetch);

        await expect(source("picky.test").upload("GENERAL", picture)).rejects.toThrow(
            /refused the upload \(400 error-invalid-file-type\)/
        );
    });

    it("does not try to post a file the server never said it stored", async () => {
        const stub = server(() => new Response(JSON.stringify({ success: true }), { status: 200 }));
        vi.stubGlobal("fetch", stub.fetch);

        await expect(source("mute.test").upload("GENERAL", picture)).rejects.toThrow(/did not say which file/);
        expect(stub.calls).toHaveLength(1);
    });

    it("says the bytes arrived when it is the posting that failed", async () => {
        // Worth telling apart: this one leaves a temporary file on the server, invisible in the room
        // and swept after 24 hours. The upload failing leaves nothing at all.
        const stub = server((path) => (path.includes("rooms.media/") ? stored() : new Response("{}", { status: 403 })));
        vi.stubGlobal("fetch", stub.fetch);

        await expect(source("halfway.test").upload("GENERAL", picture)).rejects.toThrow(
            /took the upload and refused to post it \(403\)/
        );
    });
});
