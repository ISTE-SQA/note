import type { ContainerApi } from "@note/plugin-api";
import { describe, expect, it } from "vitest";
import { knownParts, knownPeople, readPeople, rememberParts, samePeople } from "../src/lib/people";

/** A people folder of one page, counting the listings it answers. */
function folder(status: () => string) {
    let listings = 0;
    const containers = {
        async children() {
            listings++;
            await new Promise((resolve) => setTimeout(resolve, 5));
            return {
                items: [
                    { id: "p1", type: "rocketchat-user", title: "Anna", config: { username: "anna", status: status() } }
                ],
                nextCursor: null
            };
        }
    } as unknown as ContainerApi;
    return { containers, listings: () => listings };
}

describe("reading the people folder", () => {
    it("is one walk for the rail and the conversation asking as a server opens", async () => {
        const { containers, listings } = folder(() => "online");
        const [rail, conversation] = await Promise.all([
            readPeople(containers, "people"),
            readPeople(containers, "people")
        ]);
        expect(listings()).toBe(1);
        expect(rail).toBe(conversation);
    });

    it("walks again for somebody who asks after being told a status moved", async () => {
        let status = "online";
        const { containers, listings } = folder(() => status);
        const first = readPeople(containers, "people");
        await new Promise((resolve) => setTimeout(resolve, 1));
        status = "away";
        const later = await readPeople(containers, "people");
        await first;
        expect(listings()).toBe(2);
        expect(later.get("anna")?.status).toBe("away");
    });
});

describe("what a conversation draws with before it has read the server", () => {
    it("is the folder's last reading", async () => {
        const { containers } = folder(() => "busy");
        expect(knownPeople("known-folder")).toBeUndefined();
        const read = await readPeople(containers, "known-folder");
        expect(knownPeople("known-folder")).toBe(read);
    });

    it("only counts as a change when a dot or a name would", () => {
        const anna = { containerId: "p1", status: "online", name: "Anna" };
        const same = new Map([["anna", { ...anna }]]);
        expect(samePeople(new Map([["anna", anna]]), same)).toBe(true);
        expect(samePeople(new Map([["anna", anna]]), new Map([["anna", { ...anna, status: "away" }]]))).toBe(false);
        expect(samePeople(new Map([["anna", anna]]), new Map([["anna", { ...anna, name: "Anna K." }]]))).toBe(false);
        expect(samePeople(new Map([["anna", anna]]), new Map())).toBe(false);
    });

    it("keeps a room's and a discussion's server parts apart, since they read different sections", () => {
        rememberParts("server", false, { peopleFolder: "people", siblings: [] });
        expect(knownParts("server", false)?.peopleFolder).toBe("people");
        expect(knownParts("server", true)).toBeUndefined();
    });
});
