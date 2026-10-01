// @vitest-environment jsdom
//
// The quote is built with `DOMParser`, so what has to be right is where the parser puts the sender's
// markup — a string check would agree with a string implementation and prove nothing.
import { readDraft } from "../src/lib/draft";
import { foldQuotedHtml, splitQuoted } from "../src/lib/quoted";
import { fromDataUri, quotableHtml, quotedTrail, type StoredPart } from "../src/lib/trail";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

const info = {
    uid: 1,
    messageId: "<abc@note.test>",
    threadKey: "<root@note.test>",
    from: "bob@note.test",
    fromName: "Bob Fischer",
    to: ["alice@note.test"],
    cc: [],
    date: "2026-09-30T10:00:00.000Z",
    seen: true,
    hasAttachments: false,
    preview: ""
};

const OUTLOOK = `<html><head><style>p.MsoNormal{margin:0;font-family:Calibri}</style>
<script>alert(1)</script></head>
<body style="background:#f4f4f4">
<p class="MsoNormal" onclick="steal()">Thursday at 12?</p>
<p><a href="javascript:alert(1)">click</a> <a href="https://example.com/agenda">agenda</a></p>
<img src="cid:logo1@01DB"><img src="https://tracker.example/pixel.gif">
<div id="divRplyFwdMsg"><b>From:</b> Alice</div>
<blockquote><p>Lunch this week?</p><img src="cid:logo2@01DB"><img src="cid:gone@01DB"></blockquote>
</body></html>`;

/** The same logo stored twice under two `cid`s, as an Outlook thread does: one blob behind both. */
const PARTS = new Map<string, StoredPart>([
    ["logo1@01DB", { id: "f1", blobId: "b-logo" }],
    ["logo2@01DB", { id: "f2", blobId: "b-logo" }]
]);

describe("quotableHtml", () => {
    const quoted = quotableHtml(OUTLOOK, PARTS, "x@note");
    const body = new DOMParser().parseFromString(`<body>${quoted.html}</body>`, "text/html").body;

    it("keeps the sender's markup, stylesheet and look", () => {
        expect(body.querySelector("p.MsoNormal")?.textContent).toBe("Thursday at 12?");
        expect(body.querySelector("style")?.textContent).toContain("p.MsoNormal");
        expect(quoted.html).toContain("background:#f4f4f4");
        expect(body.querySelector("blockquote p")?.textContent).toBe("Lunch this week?");
    });

    it("takes out what runs, and nothing else", () => {
        expect(body.querySelector("script")).toBeNull();
        expect(body.querySelector("[onclick]")).toBeNull();
        expect(body.querySelector('a[href^="javascript"]')).toBeNull();
        expect(body.querySelector('a[href="https://example.com/agenda"]')).not.toBeNull();
    });

    it("leaves remote pictures for the recipient's client to decide about", () => {
        // Held back when *we* read a mail; a quote is going to somebody else.
        expect(body.querySelector('img[src="https://tracker.example/pixel.gif"]')).not.toBeNull();
    });

    it("sends one part per picture, however many cids name it", () => {
        expect(quoted.inline).toEqual([{ id: "f1", cid: "logo1@01DB" }]);
        const sources = Array.from(body.querySelectorAll('img[src^="cid:"]')).map((image) => image.getAttribute("src"));
        expect(sources).toEqual(["cid:logo1@01DB", "cid:logo1@01DB", "cid:gone@01DB"]);
    });
});

describe("quotableHtml with the pictures written in", () => {
    // What the mirror actually stores: `simpleParser` turns every `cid:` part into a `data:` URI.
    const dot =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const stored = `<p>Bob<br><img src="${dot}"></p><blockquote><p>Alice<br><img src="${dot}"></p></blockquote>`;
    const quoted = quotableHtml(stored, new Map(), "x@note");

    it("makes each distinct picture one part, and points every copy at it", () => {
        expect(quoted.pictures).toEqual([{ cid: "quoted-1.x@note", uri: dot }]);
        expect(quoted.html).not.toContain("data:");
        expect(quoted.html.match(/cid:quoted-1\.x@note/g)).toHaveLength(2);
    });

    it("reads the bytes back out of the URI", () => {
        const decoded = fromDataUri(dot);
        expect(decoded?.contentType).toBe("image/png");
        expect(Array.from(decoded!.bytes.slice(1, 4))).toEqual([0x50, 0x4e, 0x47]);
        expect(fromDataUri("data:text/plain,hello%20there")?.bytes).toEqual(new TextEncoder().encode("hello there"));
        expect(fromDataUri("cid:nothing")).toBeUndefined();
    });
});

describe("quotedTrail", () => {
    const encoder = new TextEncoder();

    function message(config: Record<string, unknown>): Container {
        return {
            id: "m3",
            type: "mail-message",
            title: "Lunch",
            config: { ...info, ...config }
        } as unknown as Container;
    }

    let created: string[] = [];

    function ctxWith(containers: Container[], options: { markdown?: string; html?: string } = {}) {
        created = [];
        const files = [
            { id: "f1", type: "file", config: { cid: "logo1@01DB", blobId: "b-logo" } },
            { id: "f2", type: "file", config: { cid: "logo2@01DB", blobId: "b-logo" } }
        ];
        return {
            containers: {
                get: async (id: string) => {
                    const found = containers.find((entry) => entry.id === id);
                    if (!found) {
                        throw new Error("not found");
                    }
                    return found;
                },
                children: async () => ({ items: files, nextCursor: null }),
                create: async (input: { title: string }) => {
                    created.push(input.title);
                    return { id: `stored-${created.length}` };
                },
                update: async () => ({})
            },
            blobs: {
                upload: async (_containerId: string, file: File) => ({ id: `blob-${file.name}` }),
                bytes: async (blobId: string) => {
                    if (blobId !== "b-html" || options.html === undefined) {
                        throw new Error("no such blob");
                    }
                    return encoder.encode(options.html).buffer;
                }
            },
            document: async () => ({
                ready: Promise.resolve(),
                doc: { getText: () => ({ toString: () => options.markdown ?? "" }) }
            })
        } as never;
    }

    function draft(config: Record<string, unknown>) {
        return readDraft({ id: "d", type: "mail-draft", title: "Re: Lunch", config } as unknown as Container);
    }

    const markdown = "Thursday at 12?\n\n> On Monday, Alice wrote:\n> Lunch this week?";

    it("quotes the sender's HTML in the HTML half and the markdown in the text half", async () => {
        const trail = await quotedTrail(
            ctxWith([message({ htmlBlobId: "b-html" })], { markdown, html: OUTLOOK }),
            draft({ mode: "reply", answering: "m3" }),
            "d"
        );
        expect(trail?.markdown).toContain("**From:** Bob Fischer <bob@note.test>");
        expect(trail?.markdown).toContain("> > Lunch this week?");
        expect(trail?.html).toContain('<blockquote type="cite"');
        expect(trail?.html).toContain('class="MsoNormal"');
        expect(trail?.html).toContain('href="mailto:bob@note.test"');
        expect(trail?.inline).toEqual([{ id: "f1", cid: "logo1@01DB" }]);
    });

    it("stores the original's written-in pictures under the draft and sends them as parts", async () => {
        const dot =
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        const trail = await quotedTrail(
            ctxWith([message({ htmlBlobId: "b-html" })], {
                markdown,
                html: `<p>Bob<img src="${dot}"><img src="${dot}"></p>`
            }),
            draft({ mode: "reply", answering: "m3" }),
            "d"
        );
        expect(created).toHaveLength(1);
        expect(trail?.inline).toEqual([{ id: "stored-1", cid: expect.stringMatching(/^quoted-1\./) }]);
        expect(trail?.html).not.toContain("data:");
    });

    it("quotes a plain-text mail from its markdown in both halves", async () => {
        const trail = await quotedTrail(
            ctxWith([message({})], { markdown }),
            draft({ mode: "replyAll", answering: "m3" }),
            "d"
        );
        expect(trail?.html).toContain("<p>Thursday at 12?</p>");
        expect(trail?.inline).toEqual([]);
    });

    it("falls back to the markdown when the stored HTML will not load", async () => {
        const trail = await quotedTrail(
            ctxWith([message({ htmlBlobId: "b-html" })], { markdown }),
            draft({ mode: "reply", answering: "m3" }),
            "d"
        );
        expect(trail?.html).toContain("<p>Thursday at 12?</p>");
    });

    it("keeps base64 pictures out of the text half", async () => {
        const trail = await quotedTrail(
            ctxWith([message({})], { markdown: `Hi\n\n![logo](data:image/png;base64,${"A".repeat(5000)})` }),
            draft({ mode: "reply", answering: "m3" }),
            "d"
        );
        expect(trail?.markdown).toContain("> logo");
        expect(trail?.markdown).not.toContain("base64");
    });

    it("quotes under a forward started now, and not under one that already carries its quote", async () => {
        const ctx = ctxWith([message({})], { markdown });
        expect(
            await quotedTrail(ctx, draft({ mode: "forward", answering: "m3", quoteOnSend: true }), "d")
        ).not.toBeNull();
        // Started before the quote moved to the send: it is already in the body.
        expect(await quotedTrail(ctx, draft({ mode: "forward", answering: "m3" }), "d")).toBeNull();
    });

    it("quotes nothing under a new mail, and never refuses one because the original has gone", async () => {
        expect(await quotedTrail(ctxWith([message({})]), draft({ mode: "new" }), "d")).toBeNull();
        expect(await quotedTrail(ctxWith([message({})]), draft({}), "d")).toBeNull();
        expect(await quotedTrail(ctxWith([]), draft({ mode: "reply", answering: "m3" }), "d")).toBeNull();
    });

    it("folds away when the sent copy is read back, in both halves", async () => {
        const trail = await quotedTrail(
            ctxWith([message({ htmlBlobId: "b-html" })], { markdown, html: OUTLOOK }),
            draft({ mode: "reply", answering: "m3" }),
            "d"
        );
        const folded = foldQuotedHtml(`<html><body><p>Thursday works.</p>${trail!.html}</body></html>`);
        expect(folded.quoted).toBe(true);
        const body = new DOMParser().parseFromString(folded.html, "text/html").body;
        const toggle = body.querySelector("[data-note-quote-toggle]")!;
        const visible = body.innerHTML.slice(0, body.innerHTML.indexOf(toggle.outerHTML));
        expect(visible).toContain("Thursday works.");
        expect(visible).not.toContain("From:");

        expect(splitQuoted(`Thursday works.\n${trail!.markdown}`).said.trim()).toBe("Thursday works.");
    });
});
