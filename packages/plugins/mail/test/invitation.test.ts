import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Container } from "@note/protocol";
import { chooseCalendar, forgetCalendar } from "../src/lib/invitation";

/**
 * Which calendar an invitation is filed in. The account's own setting is the point of this: before it
 * existed, every account in the deployment shared one answer, remembered only for a session.
 */
function container(overrides: Partial<Container>): Container {
    return {
        id: "c1",
        type: "mail-message",
        pluginId: "dev.note.mail",
        parentId: null,
        sortKey: "a0",
        title: "",
        icon: null,
        color: null,
        ownerId: "u1",
        config: null,
        linkTo: null,
        hasChildren: false,
        permission: "admin",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null,
        ...overrides
    } as Container;
}

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

describe("choosing a calendar for an invitation", () => {
    beforeEach(() => forgetCalendar());

    it("uses the account's configured calendar without asking", async () => {
        const pickContainer = vi.fn();
        const account = container({ id: "acc", type: "mail-account", config: { calendarId: "cal-work" } });
        const ctx = { ui: { pickContainer } } as never;

        expect(await chooseCalendar(ctx, account)).toBe("cal-work");
        expect(pickContainer).not.toHaveBeenCalled();
    });

    it("asks when the account has none, and writes the answer onto the account", async () => {
        // The question is asked once *ever*, not once per browser session: the answer goes into the
        // same field the account dialog offers (ADR 0027).
        const pickContainer = vi.fn().mockResolvedValue("cal-picked");
        const update = vi.fn().mockResolvedValue(undefined);
        const account = container({ id: "acc", type: "mail-account", config: {} });
        const ctx = { ui: { pickContainer }, containers: { update }, log } as never;

        expect(await chooseCalendar(ctx, account)).toBe("cal-picked");
        expect(await chooseCalendar(ctx, account)).toBe("cal-picked");
        expect(pickContainer).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledWith("acc", { config: { calendarId: "cal-picked" } });
    });

    it("keeps the session's answer when the account will not take it", async () => {
        // A reader with `view` on somebody else's account may still file an invitation of their own.
        const pickContainer = vi.fn().mockResolvedValue("cal-picked");
        const update = vi.fn().mockRejectedValue(new Error("forbidden"));
        const account = container({ id: "acc", type: "mail-account", config: {} });
        const ctx = { ui: { pickContainer }, containers: { update }, log } as never;

        expect(await chooseCalendar(ctx, account)).toBe("cal-picked");
        expect(await chooseCalendar(ctx, account)).toBe("cal-picked");
        expect(pickContainer).toHaveBeenCalledTimes(1);
    });

    it("prefers a second account's own setting over what was remembered for the first", async () => {
        const pickContainer = vi.fn().mockResolvedValue("cal-picked");
        const ctx = { ui: { pickContainer }, containers: { update: vi.fn() }, log } as never;
        await chooseCalendar(ctx, container({ id: "a", type: "mail-account", config: {} }));

        const personal = container({ id: "b", type: "mail-account", config: { calendarId: "cal-personal" } });
        expect(await chooseCalendar(ctx, personal)).toBe("cal-personal");
    });
});
