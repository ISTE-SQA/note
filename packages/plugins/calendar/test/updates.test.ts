import { emptyFields, readEvent, type EventFields, type Invitee } from "../src/lib/model";
import { invitedAlready, needsResending, staleInvitees, tellInvitees } from "../src/lib/invitations";
import { parseIcs } from "../src/lib/ics";
import type { ContainerContext } from "@note/plugin-api";
import { describe, expect, it } from "vitest";

/**
 * The back half of an invitation (ADR 0080): telling the people who already have one that the
 * appointment has moved, or that it is off.
 *
 * What these pin down is the part that is invisible until it is wrong — a `SEQUENCE` that did not
 * rise, a message that went to somebody who was never invited, an answer wiped by the update that
 * was supposed to preserve it, a half-finished send that forgot who it had reached.
 */

const now = new Date("2026-08-27T09:00:00.000Z");

/** Sent before the event moved, so this person is holding the old version. */
const anna: Invitee = {
    channel: "mail",
    address: "anna@example.org",
    name: "Anna Weiss",
    providerId: "dev.note.mail",
    sentAt: "2026-08-25T10:00:00.000Z",
    partstat: "ACCEPTED",
    answeredAt: "2026-08-25T11:00:00.000Z"
};

/** On the list and never told, which is the whole point of the distinction. */
const chris: Invitee = {
    channel: "chat",
    address: "chris",
    name: "Chris Lindqvist",
    providerId: "dev.note.rocketchat"
};

const moved: EventFields = {
    ...emptyFields,
    start: "2026-08-28T12:00:00.000Z",
    end: "2026-08-28T13:00:00.000Z",
    sequence: 2,
    changedAt: "2026-08-26T08:00:00.000Z",
    invitees: [anna, chris]
};

/**
 * A context with one recording channel per provider, and nothing else this path touches.
 *
 * `refuse` is a provider that throws, which is how a mail server being down is spelled here: the
 * point of most of these tests is what is written down when *some* of the sends fail.
 */
function fakeCtx(options: { refuse?: string[] } = {}): {
    ctx: ContainerContext;
    sends: { providerId: string; to: string; method: string; ics: string }[];
} {
    const sends: { providerId: string; to: string; method: string; ics: string }[] = [];
    const handle = (providerId: string) => ({
        providerId,
        invoke: async (args: unknown) => {
            const { to, invitation } = args as {
                to: { address: string };
                invitation: { method: string; ics: string };
            };
            if (options.refuse?.includes(providerId)) {
                throw new Error(`${providerId} is down`);
            }
            sends.push({ providerId, to: to.address, method: invitation.method, ics: invitation.ics });
            return { sentAt: now.toISOString(), containerId: `message-${sends.length}` };
        }
    });
    const ctx = {
        containerId: "the-calendar",
        platform: {
            locale: "en-GB",
            user: { displayName: "Niklas Krieger", email: "niklas@example.org" }
        },
        capabilities: {
            all: async () => [handle("dev.note.mail"), handle("dev.note.rocketchat")]
        },
        log: { warn: () => {}, debug: () => {}, info: () => {}, error: () => {} }
    } as unknown as ContainerContext;
    return { ctx, sends };
}

describe("who is holding an out-of-date invitation", () => {
    it("counts the people who were told, before the change", () => {
        expect(staleInvitees(moved).map((invitee) => invitee.address)).toEqual(["anna@example.org"]);
    });

    it("does not count somebody who was never invited at all", () => {
        // Chris is on the guest list and has had nothing. There is no old version to correct.
        expect(invitedAlready(moved).map((invitee) => invitee.address)).toEqual(["anna@example.org"]);
    });

    it("goes quiet once the invitation is newer than the change", () => {
        const told = { ...anna, sentAt: "2026-08-26T09:00:00.000Z" };
        expect(needsResending(told, moved.changedAt)).toBe(false);
        expect(staleInvitees({ ...moved, invitees: [told] })).toEqual([]);
    });

    it("says nothing about an event that has never been changed", () => {
        expect(staleInvitees({ ...moved, changedAt: "" })).toEqual([]);
    });
});

describe("sending an update", () => {
    it("tells only the people who were actually invited, on the channel they were invited on", async () => {
        const { ctx, sends } = fakeCtx();
        const outcome = await tellInvitees({
            ctx,
            title: "Sprint planning",
            fields: moved,
            method: "REQUEST",
            containerId: "the-event",
            persist: async () => {},
            now
        });

        expect(outcome).toMatchObject({ sent: 1, failed: 0 });
        expect(sends).toHaveLength(1);
        expect(sends[0]).toMatchObject({ providerId: "dev.note.mail", to: "anna@example.org", method: "REQUEST" });
    });

    it("raises the sequence, so the other end treats it as an update and not a duplicate", async () => {
        const { ctx, sends } = fakeCtx();
        const outcome = await tellInvitees({
            ctx,
            title: "Sprint planning",
            fields: moved,
            method: "REQUEST",
            containerId: "the-event",
            persist: async () => {},
            now
        });

        expect(outcome.fields.sequence).toBe(3);
        expect(parseIcs(sends[0].ics)[0].sequence).toBe(3);
    });

    it("quotes the event's own id, not the calendar the gesture came from", async () => {
        // The grid's context is the calendar. An update sent under *that* id names a meeting nobody
        // has ever heard of, so the guest keeps the original and gets a second one beside it.
        const { ctx, sends } = fakeCtx();
        await tellInvitees({
            ctx,
            title: "Sprint planning",
            fields: moved,
            method: "REQUEST",
            containerId: "the-event",
            persist: async () => {},
            now
        });

        expect(parseIcs(sends[0].ics)[0].uid).toBe("the-event");
    });

    it("carries the answers already given instead of resetting everybody to no answer", async () => {
        const { ctx, sends } = fakeCtx();
        await tellInvitees({
            ctx,
            title: "Sprint planning",
            fields: moved,
            method: "REQUEST",
            containerId: "the-event",
            persist: async () => {},
            now
        });

        const attendee = parseIcs(sends[0].ics)[0].attendees.find((one) => one.address === "anna@example.org");
        expect(attendee?.partstat).toBe("ACCEPTED");
    });

    it("takes the person off the stale list, so the offer stops being made", async () => {
        const { ctx } = fakeCtx();
        const outcome = await tellInvitees({
            ctx,
            title: "Sprint planning",
            fields: moved,
            method: "REQUEST",
            containerId: "the-event",
            persist: async () => {},
            now
        });

        expect(staleInvitees(outcome.fields)).toEqual([]);
    });
});

describe("calling the meeting off", () => {
    it("marks it cancelled and says so in the message", async () => {
        const { ctx, sends } = fakeCtx();
        const outcome = await tellInvitees({
            ctx,
            title: "Sprint planning",
            fields: moved,
            method: "CANCEL",
            containerId: "the-event",
            persist: async () => {},
            now
        });

        expect(outcome.fields.status).toBe("CANCELLED");
        expect(sends[0].method).toBe("CANCEL");
        expect(parseIcs(sends[0].ics)[0].method).toBe("CANCEL");
        expect(sends[0].ics).toContain("STATUS:CANCELLED");
    });

    it("still marks it off here when there is nobody to tell", async () => {
        const { ctx, sends } = fakeCtx();
        const alone = { ...moved, invitees: [chris] };
        const outcome = await tellInvitees({
            ctx,
            title: "Sprint planning",
            fields: alone,
            method: "CANCEL",
            containerId: "the-event",
            persist: async () => {},
            now
        });

        expect(outcome.fields.status).toBe("CANCELLED");
        expect(sends).toHaveLength(0);
    });
});

describe("a send that goes wrong halfway", () => {
    const twoTold: EventFields = {
        ...moved,
        invitees: [anna, { ...chris, sentAt: "2026-08-25T10:00:00.000Z" }]
    };

    it("writes down who was reached, so pressing it again retries only the rest", async () => {
        const first = fakeCtx({ refuse: ["dev.note.rocketchat"] });
        const outcome = await tellInvitees({
            ctx: first.ctx,
            title: "Sprint planning",
            fields: twoTold,
            method: "REQUEST",
            containerId: "the-event",
            persist: async () => {},
            now
        });

        expect(outcome).toMatchObject({ sent: 1, failed: 1 });
        expect(staleInvitees(outcome.fields).map((invitee) => invitee.address)).toEqual(["chris"]);

        // The channel comes back, and the second press reaches exactly the one that was missed.
        const second = fakeCtx();
        const retried = await tellInvitees({
            ctx: second.ctx,
            title: "Sprint planning",
            fields: outcome.fields,
            method: "REQUEST",
            containerId: "the-event",
            persist: async () => {},
            now: new Date("2026-08-27T09:05:00.000Z")
        });

        expect(retried).toMatchObject({ sent: 2, failed: 0 });
        expect(staleInvitees(retried.fields)).toEqual([]);
    });

    it("saves the raised sequence before anything leaves, so the next update can still beat it", async () => {
        const { ctx } = fakeCtx({ refuse: ["dev.note.mail", "dev.note.rocketchat"] });
        const saved: number[] = [];
        const outcome = await tellInvitees({
            ctx,
            title: "Sprint planning",
            fields: twoTold,
            method: "REQUEST",
            containerId: "the-event",
            persist: async (next) => void saved.push(next.sequence),
            now
        });

        expect(outcome.failed).toBe(2);
        expect(saved[0]).toBe(3);
    });

    it("records why each one did not go", async () => {
        const { ctx } = fakeCtx({ refuse: ["dev.note.mail", "dev.note.rocketchat"] });
        const outcome = await tellInvitees({
            ctx,
            title: "Sprint planning",
            fields: twoTold,
            method: "REQUEST",
            containerId: "the-event",
            persist: async () => {},
            now
        });

        expect(outcome.fields.invitees[0].error).toContain("is down");
    });
});

describe("an answer that came back", () => {
    it("survives a round trip through the stored config", () => {
        // `calendar.applyResponse` writes these onto the guest list; the reader dropped them, so every
        // reply was forgotten on the next open and an update then carried that emptiness back out.
        const stored = { start: moved.start, end: moved.end, invitees: [anna] };
        const read = readEvent(stored);

        expect(read.invitees[0].partstat).toBe("ACCEPTED");
        expect(read.invitees[0].answeredAt).toBe("2026-08-25T11:00:00.000Z");
    });

    it("ignores a partstat that is not one of the four", () => {
        const read = readEvent({ start: moved.start, invitees: [{ ...anna, partstat: "MAYBE-LATER" }] });

        expect(read.invitees[0].partstat).toBeUndefined();
    });
});
