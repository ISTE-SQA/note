import { readFileSync } from "node:fs";
import { RocketChatSource } from "../service/rocketchat.js";
import { previewFor, readSettings, wordsOf } from "../service/source.js";
import { BLOCKS_LIMIT, blocksText, findAction, readAnswer, readBlocks } from "../src/lib/uikit.js";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * An app's message (ADR 0230): what is kept of its blocks, what they say, and what a press may reach.
 *
 * The poll below is the shape a RocketChat app posts — taken from a message `chat.sendMessage` stored
 * on the 8.8.1 test server, which keeps blocks exactly as they were sent.
 */

const APP = "poll-app";

const poll = [
    { type: "section", blockId: "q", appId: APP, text: { type: "mrkdwn", text: "*Lunch on Friday?*" } },
    { type: "divider", blockId: "d1", appId: APP },
    {
        type: "section",
        blockId: "opt-0",
        appId: APP,
        text: { type: "mrkdwn", text: "Pizza `██░░` 2 votes" },
        accessory: {
            type: "button",
            appId: APP,
            blockId: "opt-0",
            actionId: "vote",
            value: "0",
            text: { type: "plain_text", text: "Vote" }
        }
    },
    { type: "context", blockId: "c0", appId: APP, elements: [{ type: "mrkdwn", text: "@nik, @anna" }] },
    {
        type: "actions",
        blockId: "a",
        appId: APP,
        elements: [
            {
                type: "button",
                actionId: "finish",
                style: "danger",
                value: "finish",
                text: { type: "plain_text", text: "Finish poll" }
            },
            {
                type: "overflow",
                actionId: "more",
                options: [
                    { value: "add", text: { type: "plain_text", text: "Add an option" } },
                    { value: "anon", text: { type: "plain_text", text: "Make it anonymous" } }
                ]
            }
        ]
    }
];

describe("reading an app's blocks", () => {
    it("keeps what it can draw, and takes an element's app and block from the block it sits in", () => {
        const blocks = readBlocks(poll);
        expect(blocks.map((block) => block.type)).toEqual(["section", "divider", "section", "context", "actions"]);
        const actions = blocks[4]!;
        expect(actions.type === "actions" && actions.elements[0]).toMatchObject({
            type: "button",
            appId: APP,
            blockId: "a",
            actionId: "finish",
            style: "danger"
        });
    });

    it("never throws, and drops what is not a block", () => {
        expect(readBlocks(undefined)).toEqual([]);
        expect(readBlocks("blocks")).toEqual([]);
        expect(readBlocks([null, 3, [], { type: "section" }, { type: "actions", elements: "x" }])).toEqual([]);
    });

    it("keeps what it does not draw as a marker with its words, not as the app wrote it", () => {
        const blocks = readBlocks([
            { type: "input", label: { type: "plain_text", text: "Your name" }, element: { type: "plain_text_input" } },
            { type: "actions", elements: [{ type: "datepicker", placeholder: { type: "plain_text", text: "When" } }] }
        ]);
        expect(blocks).toEqual([
            { type: "unsupported", kind: "input", text: "Your name" },
            { type: "actions", elements: [{ type: "unsupported", kind: "datepicker", text: "When" }] }
        ]);
    });

    it("keeps only web links, so an app cannot put a script behind a button", () => {
        const [block] = readBlocks([
            {
                type: "actions",
                appId: APP,
                elements: [
                    {
                        type: "button",
                        actionId: "x",
                        url: "javascript:alert(1)",
                        text: { type: "plain_text", text: "a" }
                    },
                    {
                        type: "button",
                        actionId: "y",
                        url: "https://example.org",
                        text: { type: "plain_text", text: "b" }
                    }
                ]
            }
        ]);
        expect(block?.type === "actions" && block.elements.map((element) => "url" in element && element.url)).toEqual([
            false,
            "https://example.org"
        ]);
    });
});

describe("what an app's message says", () => {
    it("is its question, its options and who voted, and not its buttons", () => {
        expect(blocksText(readBlocks(poll))).toBe("*Lunch on Friday?*\n\nPizza `██░░` 2 votes\n\n@nik, @anna");
    });

    it("comes after the message's own text, and leaves a message with no blocks exactly as it was", () => {
        expect(wordsOf({ markdown: "Poll time ", blocks: readBlocks(poll.slice(0, 1)) })).toBe(
            "Poll time\n\n*Lunch on Friday?*"
        );
        // Text the blocks already say is not said again in front of them.
        expect(wordsOf({ markdown: "Lunch on Friday?", blocks: readBlocks(poll.slice(0, 1)) })).toBe(
            "*Lunch on Friday?*"
        );
        expect(wordsOf({ markdown: "  as it was  " })).toBe("  as it was  ");
    });

    it("is what a room's row previews, credited to the app's account", () => {
        const preview = previewFor({
            id: "m1",
            at: "2026-10-15T10:00:00.000Z",
            updatedAt: "2026-10-15T10:00:00.000Z",
            authorId: "bot",
            authorName: "Poll",
            username: "poll.bot",
            markdown: "",
            file: undefined,
            system: false,
            threadId: undefined,
            replyCount: 0,
            reactions: [],
            editedAt: undefined,
            blocks: readBlocks(poll)
        });
        expect(preview).toEqual({ lastText: "Lunch on Friday? Pizza ██░░ 2 votes @nik, @anna", lastBy: "Poll" });
    });
});

describe("what a press may reach", () => {
    const blocks = readBlocks(poll);

    it("finds a button by its block and action, with the app the stored blocks name", () => {
        expect(findAction(blocks, { blockId: "opt-0", actionId: "vote", value: "0" })).toEqual({
            appId: APP,
            blockId: "opt-0",
            actionId: "vote",
            value: "0"
        });
    });

    it("refuses a press on something that was never shown, or a value the button does not carry", () => {
        expect(findAction(blocks, { blockId: "opt-9", actionId: "vote", value: "9" })).toBeUndefined();
        expect(findAction(blocks, { blockId: "opt-0", actionId: "vote", value: "1" })).toBeUndefined();
    });

    it("takes a menu's choice only when it is one of the menu's options", () => {
        expect(findAction(blocks, { blockId: "a", actionId: "more", value: "anon" })?.value).toBe("anon");
        expect(findAction(blocks, { blockId: "a", actionId: "more", value: "delete-everything" })).toBeUndefined();
    });

    it("cannot be pressed when no app drew it", () => {
        const orphan = readBlocks([
            { type: "actions", elements: [{ type: "button", actionId: "x", text: { type: "plain_text", text: "x" } }] }
        ]);
        expect(findAction(orphan, { blockId: "", actionId: "x" })).toBeUndefined();
    });
});

describe("what an app answers", () => {
    it("is done, a window this client does not draw, or the app's own refusal", () => {
        expect(readAnswer({})).toEqual({ kind: "done" });
        expect(readAnswer(undefined)).toEqual({ kind: "done" });
        expect(readAnswer({ type: "modal.open", view: {} })).toEqual({ kind: "view", surface: "modal", view: {} });
        expect(readAnswer({ type: "contextual_bar.update" })).toEqual({ kind: "view", surface: "contextual_bar" });
        expect(readAnswer({ type: "errors", errors: { vote: "This poll is closed." } })).toEqual({
            kind: "error",
            message: "This poll is closed.",
            fields: { vote: "This poll is closed." }
        });
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

function server(answer: (url: URL) => Response) {
    const calls: { path: string; body: unknown }[] = [];
    const fetcher = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/v1/login")) {
            return new Response(JSON.stringify({ data: { userId: "u1", authToken: "session" } }), { status: 200 });
        }
        const parsed = new URL(url);
        calls.push({ path: parsed.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return answer(parsed);
    }) as unknown as typeof fetch;
    return { calls, fetch: fetcher };
}

const source = (host: string): RocketChatSource =>
    new RocketChatSource(readSettings({ url: `http://${host}`, auth: "token" }, { token: "pat" }));

describe("the wire", () => {
    it("reads a 400 for a message as gone, and anything else as not knowing", async () => {
        vi.stubGlobal("fetch", server(() => new Response(JSON.stringify({ success: false }), { status: 400 })).fetch);
        await expect(source("gone.test").fetchMessage("m1")).resolves.toBeUndefined();
        // An outage is not a deleted message: a caller that took it for one would retitle a quote
        // for good, or send again what was already sent.
        vi.stubGlobal("fetch", server(() => new Response("", { status: 503 })).fetch);
        await expect(source("down.test").fetchMessage("m1")).rejects.toThrow("answered 503");
    });

    // Security review 2026-12-14, H3: a message filed under a room must be one the server says is in it.
    it("answers nothing for a message in another room than the one asked about", async () => {
        const stub = server(
            () => new Response(JSON.stringify({ message: { _id: "m1", rid: "OTHER", ts: "2026-10-15T10:00:00.000Z" } }))
        );
        vi.stubGlobal("fetch", stub.fetch);

        await expect(source("rooms.test").fetchMessage("m1", "GENERAL")).resolves.toBeUndefined();
        expect((await source("rooms.test").fetchMessage("m1", "OTHER"))?.id).toBe("m1");
        // Without a room, as a quote's or a send's read-back asks, it is the message wherever it is.
        expect((await source("rooms.test").fetchMessage("m1"))?.id).toBe("m1");
    });

    it("reads a message's blocks, and none that are past the limit", async () => {
        const huge = [{ type: "section", text: { type: "plain_text", text: "x".repeat(BLOCKS_LIMIT) } }];
        const stub = server((url) => {
            const id = url.searchParams.get("msgId");
            const blocks = id === "big" ? huge : poll;
            return new Response(
                JSON.stringify({ message: { _id: id, ts: "2026-10-15T10:00:00.000Z", msg: "", blocks } })
            );
        });
        vi.stubGlobal("fetch", stub.fetch);

        expect((await source("blocks.test").fetchMessage("m1"))?.blocks).toEqual(readBlocks(poll));
        expect((await source("blocks.test").fetchMessage("big"))?.blocks).toBeUndefined();
    });

    it("reads a real poll's question once, though the app wrote it into `msg` as well", async () => {
        // The message as the Poll app left it on the local RocketChat (`fixtures/poll-message.json`).
        // Its `msg` is the question and so is its first section; RocketChat draws `msg` only when there
        // are no blocks, and Note once drew both — the question twice, the second beside the "…" menu.
        const recorded = JSON.parse(readFileSync(new URL("./fixtures/poll-message.json", import.meta.url), "utf8")) as {
            message: { _id: string; msg: string; blocks: unknown[] };
        };
        vi.stubGlobal("fetch", server(() => new Response(JSON.stringify({ message: recorded.message }))).fetch);

        const message = (await source("poll.test").fetchMessage(recorded.message._id))!;
        expect(message.markdown).toBe("Lunch?");
        expect(message.blocks?.[0]).toMatchObject({ type: "section", text: { type: "mrkdwn", text: "Lunch?" } });
        const words = wordsOf(message);
        expect(words.split("Lunch?")).toHaveLength(2);
        expect(words.startsWith("Lunch?\n\nPizza\n\n`🟦🟦🟦🟦🟦🟦🟦🟦🟦🟦` 100.00% (1)\n\n1 vote - admin")).toBe(true);
    });

    it("presses as RocketChat's own client does, on the app's own router", async () => {
        const stub = server(() => new Response(JSON.stringify({ type: "modal.open", view: {} })));
        vi.stubGlobal("fetch", stub.fetch);

        const answer = await source("press.test").interact({
            appId: APP,
            roomId: "R1",
            messageId: "M1",
            blockId: "opt-0",
            actionId: "vote",
            value: "0"
        });

        expect(answer).toMatchObject({ kind: "view", surface: "modal" });
        expect(stub.calls).toHaveLength(1);
        expect(stub.calls[0]!.path).toBe(`/api/apps/ui.interaction/${APP}`);
        expect(stub.calls[0]!.body).toEqual({
            type: "blockAction",
            actionId: "vote",
            triggerId: expect.any(String),
            payload: { blockId: "opt-0", value: "0" },
            container: { type: "message", id: "M1" },
            rid: "R1",
            mid: "M1"
        });
    });

    it("says plainly that the app is not there, rather than RocketChat's own TypeError", async () => {
        // What 8.8.1 answers for an app id nothing is installed under.
        const stub = server(
            () =>
                new Response(JSON.stringify({ error: "Cannot read properties of undefined (reading 'call')" }), {
                    status: 500
                })
        );
        vi.stubGlobal("fetch", stub.fetch);

        await expect(
            source("gone.test").interact({
                appId: "gone",
                roomId: "R1",
                messageId: "M1",
                blockId: "b",
                actionId: "a",
                value: undefined
            })
        ).rejects.toThrow("That app is not installed or not enabled on the RocketChat server.");
    });

    it("passes on an app's own error as the app's", async () => {
        vi.stubGlobal(
            "fetch",
            server(() => new Response(JSON.stringify({ error: "poll closed" }), { status: 500 })).fetch
        );
        const press = { appId: "a", roomId: "R", messageId: "M", blockId: "b", actionId: "x", value: undefined };
        await expect(source("broken.test").interact(press)).rejects.toThrow("The app ran into an error: poll closed");
    });
});
