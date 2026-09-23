import type { ContainerApi } from "@note/plugin-api";
import { describe, expect, it } from "vitest";
import { readPeople } from "../src/lib/people";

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

    it("does not hand a copy-first walk to a caller that cannot be corrected", async () => {
        const { containers, listings } = folder(() => "online");
        await Promise.all([readPeople(containers, "people", { onUpdate: () => {} }), readPeople(containers, "people")]);
        expect(listings()).toBe(2);
    });
});
