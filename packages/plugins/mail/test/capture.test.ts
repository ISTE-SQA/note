import { manifest } from "../manifest";
import { messageOf, queueMessage, registerThread, showInThread, takeRevealed, targetOf } from "../src/lib/navigators";
import plugin from "../src/index";
import { describe, expect, it, vi } from "vitest";

/**
 * Capture, for mail (ADR 0028).
 *
 * A mirrored mail is a container of its own and is findable by it, which is right — and opening one
 * from a global search put a message on screen with no folder around it, no conversation above it and
 * nothing to reply with. `openCapture` on the account is what sends a hit to the client instead, and
 * `targetOf` is the whole of how the client knows where to go: it reads the ancestry the hit already
 * carries and never touches the network.
 */

const account = { id: "a", title: "Work", type: "mail-account" };
const inbox = { id: "f", title: "INBOX", type: "mail-folder" };

describe("targetOf", () => {
    it("puts a mail that is still on its own in the folder holding it", () => {
        expect(targetOf({ containerId: "m", type: "mail-message", title: "Invoice", path: [account, inbox] })).toEqual({
            folderId: "f",
            rowId: "m",
            subject: "Invoice"
        });
    });

    it("opens the conversation for a mail inside one, and expands the mail", () => {
        const thread = { id: "t", title: "Re: Invoice", type: "mail-thread" };
        expect(
            targetOf({ containerId: "m", type: "mail-message", title: "Re: Invoice", path: [account, inbox, thread] })
        ).toEqual({ folderId: "f", rowId: "t", messageId: "m", subject: "Re: Invoice" });
    });

    it("reaches an attachment through the mail carrying it", () => {
        const thread = { id: "t", title: "Re: Invoice", type: "mail-thread" };
        const mail = { id: "m", title: "Re: Invoice", type: "mail-message" };
        expect(
            targetOf({ containerId: "x", type: "file", title: "invoice.pdf", path: [account, inbox, thread, mail] })
        ).toEqual({ folderId: "f", rowId: "t", messageId: "m", subject: "Re: Invoice" });
    });

    it("selects a folder that is itself the hit, with nothing beside it", () => {
        expect(targetOf({ containerId: "f", type: "mail-folder", title: "INBOX", path: [account] })).toEqual({
            folderId: "f",
            subject: "INBOX"
        });
    });

    it("takes the innermost folder, which is where the mail actually is", () => {
        const nested = { id: "f2", title: "2024", type: "mail-folder" };
        expect(
            targetOf({ containerId: "m", type: "mail-message", title: "Old", path: [account, inbox, nested] })
        ).toMatchObject({ folderId: "f2", rowId: "m" });
    });

    it("does not expand a draft, which is drawn at the foot of the thread whatever else is open", () => {
        const thread = { id: "t", title: "Re: Invoice", type: "mail-thread" };
        expect(
            targetOf({ containerId: "d", type: "mail-draft", title: "Re: Invoice", path: [account, inbox, thread] })
        ).toEqual({ folderId: "f", rowId: "t", subject: "Re: Invoice" });
    });

    it("has no answer for something outside a folder", () => {
        // The account itself, or a hit whose ancestry the ACL trimmed above the mailbox. The shell
        // opens it in a tab of its own rather than the client guessing at a folder.
        expect(targetOf({ containerId: "a", type: "mail-account", title: "Work", path: [] })).toBeUndefined();
        expect(targetOf({ containerId: "m", type: "mail-message", title: "Orphan" })).toBeUndefined();
    });
});

describe("messageOf", () => {
    it("is the message itself, or the mail an attachment hangs off", () => {
        expect(messageOf({ containerId: "m", type: "mail-message" })).toBe("m");
        expect(
            messageOf({ containerId: "x", type: "file", path: [inbox, { id: "m", title: "", type: "mail-message" }] })
        ).toBe("m");
        expect(messageOf({ containerId: "t", type: "mail-thread", path: [inbox] })).toBeUndefined();
    });
});

describe("the conversation registry", () => {
    it("shows a message in a thread that is on screen", () => {
        const show = vi.fn().mockReturnValue(true);
        const stop = registerThread("t", { show });
        expect(showInThread("t", "m")).toBe(true);
        expect(show).toHaveBeenCalledWith("m", {});
        stop();
        expect(showInThread("t", "m")).toBe(false);
    });

    it("says so when the conversation on screen does not hold that message", () => {
        // Which is not the same as "not drawn yet": the caller queues for the first and falls back to
        // opening the mail in a tab for the second, so the two must be told apart.
        const stop = registerThread("t", { show: () => false });
        expect(showInThread("t", "elsewhere")).toBe(false);
        stop();
    });

    it("hands a queued request to the conversation that mounts next, once", () => {
        queueMessage("t", "m");
        expect(takeRevealed("t")).toEqual({ messageId: "m", only: false });
        expect(takeRevealed("t")).toBeUndefined();
    });

    it("carries a clicked row's request to open that mail alone", () => {
        // A row of `Sent` is the mail you sent, and opening its conversation must not expand the reply
        // that came after it as well — whether the conversation is on screen already or still mounting.
        const show = vi.fn().mockReturnValue(true);
        const stop = registerThread("t", { show });
        showInThread("t", "m", { only: true });
        expect(show).toHaveBeenCalledWith("m", { only: true });
        stop();
        queueMessage("t", "m", { only: true });
        expect(takeRevealed("t")).toEqual({ messageId: "m", only: true });
    });

    it("drops a request nobody consumed, so it cannot jump a thread opened by hand later", () => {
        vi.useFakeTimers();
        try {
            queueMessage("t", "m");
            vi.advanceTimersByTime(60_000);
            expect(takeRevealed("t")).toBeUndefined();
        } finally {
            vi.useRealTimers();
        }
    });
});

/**
 * **A type that captures must implement `reveal`.** Capture without it is strictly worse than no
 * capture: the hit opens the client and the container the person actually clicked on is thrown away,
 * so they land somewhere related to what they asked for with no sign that anything was dropped.
 *
 * The same check the rocketchat package makes, for the same reason it lives in a plugin rather than in
 * `packages/server/test/manifests.test.ts`: the server holds the manifest and has never seen a
 * `ContainerTypeImpl`, so only a package with both halves in scope can make it.
 */
describe("search capture", () => {
    const declared = manifest.containerTypes.filter((type) => (type as { openCapture?: boolean }).openCapture === true);

    it("is declared by the account and by nothing else", () => {
        expect(declared.map((type) => type.type)).toEqual(["mail-account"]);
    });

    it("is backed by a reveal on every type that declares it", () => {
        for (const type of declared) {
            const impl = plugin.containerTypes.find((candidate) => candidate.type === type.type);
            expect(impl, `${type.type} declares openCapture but has no implementation`).toBeDefined();
            expect(impl?.reveal, `${type.type} declares openCapture without a reveal`).toBeTypeOf("function");
        }
    });

    it("still lets a folder and a conversation answer for themselves", () => {
        // Capture decides where a hit *opens*; it never decides what a search covers. A folder opened
        // from the tree has a panel scoped to it, and that panel needs a reveal of its own.
        for (const type of ["mail-folder", "mail-thread"]) {
            expect(plugin.containerTypes.find((candidate) => candidate.type === type)?.reveal).toBeTypeOf("function");
        }
    });
});
