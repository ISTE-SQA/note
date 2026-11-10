import { forwardTargets, type ForwardTarget } from "../src/lib/forward.js";
import { readRoom } from "../src/lib/config.js";
import { embedQuotes, forwardText, quotedIds } from "../src/lib/quote.js";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * A forward is what RocketChat's own "Forward message" posts: a quote link to the message on a line of
 * its own, and whatever was written to go with it after. These pin that shape, that it reads back as
 * the quote it is, and the order the dialog offers rooms in.
 */

describe("the text of a forward", () => {
    it("is the quote alone when nothing was written with it", () => {
        expect(forwardText("http://localhost:3000", "abc123")).toBe("[ ](http://localhost:3000/?msg=abc123)");
        expect(forwardText("http://localhost:3000", "abc123", "  \n ")).toBe("[ ](http://localhost:3000/?msg=abc123)");
    });

    it("puts the comment on the line under the quote", () => {
        expect(forwardText("http://localhost:3000/", "abc123", " FYI *this* \n")).toBe(
            "[ ](http://localhost:3000/?msg=abc123)\nFYI *this*"
        );
    });

    it("reads back as a quote of the message it forwards", () => {
        const text = forwardText("http://localhost:3000", "abc123", "see above");
        expect(quotedIds(text)).toEqual(["abc123"]);
        expect(embedQuotes(text, (id) => (id === "abc123" ? "019ffb5d-5266-79fb-9868-0700730a6192" : undefined))).toBe(
            "!embed[019ffb5d-5266-79fb-9868-0700730a6192]{mode=embed}\nsee above"
        );
    });
});

function room(id: string, title: string, lastAt = ""): ForwardTarget {
    const container = { id, title, type: "rocketchat-channel", config: { channelId: `up-${id}`, lastAt } } as unknown;
    return { container: container as Container, info: readRoom(container as Container) };
}

describe("the rooms a message can be forwarded to", () => {
    const rooms = [
        room("a", "general", "2026-11-01T10:00:00Z"),
        room("b", "Anna Meier", "2026-11-09T10:00:00Z"),
        room("c", "random"),
        room("d", "backlog")
    ];

    it("lists the most recently active first, then by name", () => {
        expect(forwardTargets(rooms, "").map((entry) => entry.container.title)).toEqual([
            "Anna Meier",
            "general",
            "backlog",
            "random"
        ]);
    });

    it("narrows by name, ignoring case", () => {
        expect(forwardTargets(rooms, " ANNA ").map((entry) => entry.container.title)).toEqual(["Anna Meier"]);
        expect(forwardTargets(rooms, "zzz")).toEqual([]);
    });

    it("does not reorder the list it was given", () => {
        forwardTargets(rooms, "");
        expect(rooms.map((entry) => entry.container.id)).toEqual(["a", "b", "c", "d"]);
    });
});
