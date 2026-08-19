import { describe, expect, it } from "vitest";
import { atLeastAsCautious, escalate, looksLikePush, resolveRisk, riskClasses, type Risk } from "../src/risk.js";

/**
 * The classification an operation gets when its manifest did not say (ADR 0035).
 *
 * The property worth protecting here is not that any particular name resolves to any particular
 * class — it is that **silence is never permissive**. A plugin that ships an operation and forgets to
 * classify it must end up asking or closed, never running quietly in auto mode, because the failure
 * that matters is a `send` the model reached without anybody seeing it.
 */
describe("resolving a risk class", () => {
    it("never derives a permissive class from silence", () => {
        for (const name of ["mail.refresh", "wiki.page", "table.fromCells", "x.y"]) {
            const derived = resolveRisk({ name });
            expect(atLeastAsCautious(derived, "confirm")).toBe(true);
        }
        // The empty declaration is the same question with no name at all.
        expect(resolveRisk({})).toBe("confirm");
    });

    it("closes an unclassified operation whose verb is send-shaped", () => {
        for (const name of [
            "mail.send",
            "contacts.sendInvitation",
            "chat.postMessage",
            "calendar.inviteGuests",
            "rocketchat.react",
            "wiki.publishDraft",
            "mail.replyAll",
            "drive.shareWith"
        ]) {
            expect(resolveRisk({ name })).toBe("never");
        }
    });

    it("matches the verb, not the whole name", () => {
        // The verb is the last dotted segment. A *noun* containing one of the words is not a push,
        // and a plugin named `send.something` is not publishing a send.
        expect(looksLikePush("send.listMessages")).toBe(false);
        expect(looksLikePush("mail.unsend")).toBe(false);
        expect(looksLikePush("mail.send")).toBe(true);

        // And it ends at a camelCase boundary, or every word beginning "react" is a push. These two
        // are the ones the first draft got wrong.
        expect(looksLikePush("search.reactivate")).toBe(false);
        expect(looksLikePush("mail.reactionCount")).toBe(false);
        expect(looksLikePush("rocketchat.react")).toBe(true);
        expect(looksLikePush("rocketchat.reactWith")).toBe(true);
    });

    it("lets a manifest override the guess in both directions", () => {
        // Down: only the plugin knows its `post` writes into the user's own tree and reaches nobody.
        expect(resolveRisk({ name: "notes.postScript", risk: "write" })).toBe("write");
        // Up: a harmless-looking name the plugin knows is expensive.
        expect(resolveRisk({ name: "wiki.refresh", risk: "read" })).toBe("read");
        // `humanOnly` is the spelling of `never`, and an explicit class still wins over it — that is
        // what makes the field a legacy alias rather than a second, competing rule.
        expect(resolveRisk({ name: "x.y", humanOnly: true })).toBe("never");
        expect(resolveRisk({ name: "x.y", humanOnly: true, risk: "confirm" })).toBe("confirm");
    });
});

describe("comparing risk classes", () => {
    it("orders them from least to most cautious", () => {
        expect(riskClasses).toEqual(["read", "write", "confirm", "never"]);
        expect(atLeastAsCautious("never", "read")).toBe(true);
        expect(atLeastAsCautious("read", "write")).toBe(false);
    });

    it("escalates and never lowers", () => {
        // A call may be more dangerous than its declaration — moving a container somebody else made —
        // and may never be less. `escalate` is the only door, and it only opens one way.
        expect(escalate("write", "confirm")).toBe("confirm");
        expect(escalate("confirm", "write")).toBe("confirm");
        expect(escalate("read", "read")).toBe("read");
        for (const from of riskClasses) {
            for (const to of riskClasses) {
                expect(atLeastAsCautious(escalate(from, to) as Risk, from)).toBe(true);
            }
        }
    });
});
