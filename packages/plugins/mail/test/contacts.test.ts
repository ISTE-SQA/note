import type { PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { noteMessage, searchContacts } from "../service/contacts.js";
import { addressBook, searchBook } from "../src/lib/address-book.js";

function container(id: string, type: string, config: Record<string, unknown> = {}): Container {
    return { id, type, title: id, config } as unknown as Container;
}

/** A mailbox of one folder with `threads` threads of one message each, counting the listings it answers. */
function mailbox(threads: number) {
    const children = new Map<string, Container[]>();
    children.set("account", [container("inbox", "mail-folder")]);
    children.set(
        "inbox",
        Array.from({ length: threads }, (_, i) => container(`t${i}`, "mail-thread"))
    );
    for (let i = 0; i < threads; i++) {
        children.set(`t${i}`, [
            container(`m${i}`, "mail-message", {
                from: `person${i}@example.org`,
                fromName: `Person ${i}`,
                to: ["me@example.org"],
                date: `2026-09-${String((i % 28) + 1).padStart(2, "0")}T10:00:00.000Z`
            })
        ]);
    }
    let listings = 0;
    const client = {
        async *iterateChildren(id: string) {
            listings++;
            await new Promise((resolve) => setTimeout(resolve, 1));
            yield* children.get(id) ?? [];
        }
    } as unknown as PluginServiceClient;
    return { client, listings: () => listings };
}

describe("the mail address book", () => {
    it("walks a mailbox once however many letters are typed while it is cold", async () => {
        const { client, listings } = mailbox(20);
        const account = container("account", "mail-account", { address: "me@example.org" });
        const answers = await Promise.all(
            ["p", "pe", "per", "pers"].map((query) => searchContacts(client, account, query, 50))
        );
        // One listing for the account, one for the folder, one per thread — and not four times that.
        expect(listings()).toBe(22);
        expect(answers.every((answer) => answer.contacts.length === 20)).toBe(true);
        expect(answers[0]!.contacts.some((entry) => entry.address === "me@example.org")).toBe(false);
    });

    it("offers somebody the mirror has just filed without walking again", async () => {
        const { client, listings } = mailbox(2);
        const account = container("account2", "mail-account");
        // The fake answers the account's children under "account"; alias it.
        const aliased = {
            iterateChildren: (id: string) => client.iterateChildren(id === "account2" ? "account" : id)
        } as unknown as PluginServiceClient;
        await searchContacts(aliased, account, "", 10);
        const walked = listings();
        noteMessage(
            "account2",
            container("new", "mail-message", {
                from: "anna@example.org",
                fromName: "Anna Meier",
                to: [],
                date: "2026-09-30T10:00:00.000Z"
            })
        );
        const answer = await searchContacts(aliased, account, "anna", 10);
        expect(answer.contacts.map((entry) => entry.address)).toEqual(["anna@example.org"]);
        expect(listings()).toBe(walked);
    });
});

describe("searching the book in the window", () => {
    const entries = [
        { address: "susanne@example.org", name: "Susanne Roth" },
        { address: "anna.meier@example.org", name: "Anna Meier" },
        { address: "team@annaberg.de", name: "" }
    ];

    it("puts what starts with the query before what merely contains it", () => {
        expect(searchBook(entries, "an", 8).map((entry) => entry.address)).toEqual([
            "anna.meier@example.org",
            "susanne@example.org",
            "team@annaberg.de"
        ]);
    });

    it("matches any word of a name", () => {
        expect(searchBook(entries, "mei", 8).map((entry) => entry.name)).toEqual(["Anna Meier"]);
    });

    it("asks the service once per account, not once per letter", async () => {
        let calls = 0;
        const ctx = {
            rpc: async () => {
                calls++;
                return { contacts: entries };
            }
        };
        await Promise.all([addressBook(ctx as never, "a1"), addressBook(ctx as never, "a1")]);
        await addressBook(ctx as never, "a1");
        expect(calls).toBe(1);
    });
});
