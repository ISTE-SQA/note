import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import type { RowSource } from "../src/views/mail-list/rows";
import { textMatches } from "../src/views/mail-list/text-matches";

const folder = "01a00000-0000-7000-8000-0000000000f0";
const thread = "01a00000-0000-7000-8000-0000000000a1";

function message(id: string, title: string, parentId: string): Container {
    return {
        id,
        type: "mail-message",
        pluginId: "mail",
        parentId,
        sortKey: "a0",
        title,
        icon: null,
        color: null,
        ownerId: "01a00000-0000-7000-8000-0000000000aa",
        config: { from: "alice@x.test", fromName: "Alice", to: ["me@x.test"], date: "2026-11-20T10:00:00.000Z" },
        linkTo: null,
        hasChildren: false,
        permission: "edit",
        createdAt: "2026-11-20T10:00:00.000Z",
        updatedAt: "2026-11-20T10:00:00.000Z",
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null
    } as Container;
}

describe("textMatches", () => {
    it("asks the index inside the folder, and draws each hit as a mail that opens in its conversation", async () => {
        const first = message("01a00000-0000-7000-8000-0000000000b1", "Quarterly numbers", thread);
        const second = message("01a00000-0000-7000-8000-0000000000b2", "Lunch", folder);
        const asked: unknown[] = [];
        const containers = {
            search: async (query: string, options: unknown) => {
                asked.push({ query, options });
                return [
                    { id: second.id, type: "mail-message", title: second.title },
                    { id: first.id, type: "mail-message", title: first.title },
                    // Gone since it was indexed: left out rather than drawn as a broken row.
                    { id: "01a00000-0000-7000-8000-0000000000b9", type: "mail-message", title: "Gone" }
                ];
            },
            many: async (ids: readonly string[]) =>
                new Map([first, second].filter((mail) => ids.includes(mail.id)).map((mail) => [mail.id, mail]))
        } as unknown as RowSource["containers"];
        const source: RowSource = { containers, namesRecipient: () => false };
        const signal = new AbortController().signal;

        const rows = await textMatches({ containers }, source, folder, "budget", signal);

        expect(asked).toEqual([
            { query: "budget", options: { types: ["mail-message"], container: folder, limit: 30, signal } }
        ]);
        // In the index's order, each one the message itself.
        expect(rows.map((row) => [row.container.id, row.reference, row.linked])).toEqual([
            [second.id, second.id, false],
            [first.id, thread, true]
        ]);
        expect(rows[1]?.subject).toBe("Quarterly numbers");
    });

    it("answers nothing when the index has nothing", async () => {
        const containers = {
            search: async () => [],
            many: async () => new Map()
        } as unknown as RowSource["containers"];
        const source: RowSource = { containers, namesRecipient: () => false };
        expect(await textMatches({ containers }, source, folder, "nothing", new AbortController().signal)).toEqual([]);
    });
});
