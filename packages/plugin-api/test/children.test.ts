import { maybeContainer } from "../src/children.js";
import type { ContainerApi } from "../src/context.js";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * `maybeContainer` is how a plugin asks about a container it may not be allowed to read, and its
 * answer is drawn as fact: `undefined` becomes "another room", "no server", "no main page". So only a
 * refusal may come back as `undefined`; a read that failed is not a statement about the container.
 */

function containers(many: ContainerApi["many"]): ContainerApi {
    return { many } as ContainerApi;
}

const row = { id: "c1", type: "document" } as Container;

describe("maybeContainer", () => {
    it("gives the container when the batch has it", async () => {
        await expect(
            maybeContainer(
                containers(async () => new Map([["c1", row]])),
                "c1"
            )
        ).resolves.toBe(row);
    });

    it("gives nothing when the batch leaves the id out", async () => {
        await expect(
            maybeContainer(
                containers(async () => new Map()),
                "c1"
            )
        ).resolves.toBeUndefined();
    });

    it("gives nothing for a refusal carried as a status", async () => {
        const refused = Object.assign(new Error("not found"), { status: 404 });
        const forbidden = Object.assign(new Error("forbidden"), { status: 403 });
        await expect(
            maybeContainer(
                containers(() => Promise.reject(refused)),
                "c1"
            )
        ).resolves.toBeUndefined();
        await expect(
            maybeContainer(
                containers(() => Promise.reject(forbidden)),
                "c1"
            )
        ).resolves.toBeUndefined();
    });

    it("lets a failure that is not a refusal through", async () => {
        const offline = Object.assign(new Error("network"), { status: 0 });
        const broken = Object.assign(new Error("internal"), { status: 500 });
        await expect(
            maybeContainer(
                containers(() => Promise.reject(offline)),
                "c1"
            )
        ).rejects.toBe(offline);
        await expect(
            maybeContainer(
                containers(() => Promise.reject(broken)),
                "c1"
            )
        ).rejects.toBe(broken);
        await expect(
            maybeContainer(
                containers(() => Promise.reject(new Error("timed out"))),
                "c1"
            )
        ).rejects.toThrow(/timed out/);
    });
});
