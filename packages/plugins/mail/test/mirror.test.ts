import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { MailMirror } from "../service/mirror.js";
import { fakePlatform, ofType, silent } from "./platform.js";
import type { MailFolderRole, MailMessage, MailProvider } from "../service/provider.js";

/**
 * The mirror, against a mailbox that is an array and a platform that is a Map.
 *
 * Everything worth testing here is a rule about *repetition*: the mirror runs again after every
 * restart, after every poll, and whenever somebody presses "Check now", so the interesting question is
 * never "does one pass work" but "what does the second pass do". Both bugs this file pins down were
 * found by running it twice in a browser rather than once.
 */

function message(uid: number, subject: string, extra: Partial<MailMessage> = {}): MailMessage {
    return {
        uid,
        messageId: `<${uid}@note.test>`,
        inReplyTo: undefined,
        references: [],
        subject,
        from: { name: "Bob", address: "bob@note.test" },
        to: [{ name: "Alice", address: "alice@note.test" }],
        cc: [],
        date: new Date(1_700_000_000_000 + uid).toISOString(),
        markdown: `body of ${uid}`,
        attachments: [],
        seen: false,
        ...extra
    };
}

/**
 * A mailbox with one folder, recording what was asked of it.
 *
 * `uidValidity` is mutable so a test can do what a real server does when it is rebuilt: change it,
 * and start the uids again from 1.
 */
function fakeProvider(messages: MailMessage[], uidValidity = 1) {
    const asked: (number | undefined)[] = [];
    /** Which uids were flagged `\Seen`, so a test can check what a reading actually told the server. */
    const flagged: number[] = [];
    const state = { messages, uidValidity };
    const provider: MailProvider = {
        listFolders: async () => [{ path: "INBOX", name: "INBOX", noSelect: false }],
        fetchRecent: async (_path, limit, cursor) => {
            // The provider's own rule, mirrored from `imap.ts`: a mark taken under a different
            // validity is not a mark at all.
            const sinceUid = cursor && cursor.uidValidity === state.uidValidity ? cursor.uid : undefined;
            asked.push(sinceUid);
            return {
                messages: state.messages.filter((entry) => !sinceUid || entry.uid > sinceUid).slice(-limit),
                uidValidity: state.uidValidity
            };
        },
        markSeen: async (_path, uids) => {
            flagged.push(...uids);
            for (const message of state.messages) {
                if (uids.includes(message.uid)) {
                    message.seen = true;
                }
            }
        },
        send: async () => ({ messageId: "<sent@note.test>", appended: { path: "Sent", uid: 1 } }),
        close: async () => undefined
    };
    return { provider, asked, flagged, state };
}

/**
 * A mailbox with more than one folder — which is what an account actually is, and what a conversation
 * spanning `INBOX` and `Sent` needs before it can be tested at all.
 */
function fakeMailbox(folders: { path: string; name?: string; specialUse?: MailFolderRole; messages: MailMessage[] }[]) {
    const state = new Map(folders.map((folder) => [folder.path, folder.messages]));
    const provider: MailProvider = {
        listFolders: async () =>
            folders.map((folder) => ({
                path: folder.path,
                name: folder.name ?? folder.path,
                noSelect: false,
                specialUse: folder.specialUse
            })),
        fetchRecent: async (path, limit, cursor) => {
            const messages = state.get(path) ?? [];
            const sinceUid = cursor?.uid;
            return {
                messages: messages.filter((entry) => !sinceUid || entry.uid > sinceUid).slice(-limit),
                uidValidity: 1
            };
        },
        markSeen: async () => undefined,
        send: async () => ({ messageId: "<sent@note.test>", appended: { path: "Sent", uid: 1 } }),
        close: async () => undefined
    };
    return { provider, state };
}

function mirrorFor(platform: ReturnType<typeof fakePlatform>, provider: MailProvider): MailMirror {
    return new MailMirror({ client: platform.client, logger: silent, connect: () => provider });
}

function accountIn(platform: ReturnType<typeof fakePlatform>): Container {
    return platform.make({
        type: "mail-account",
        parentId: null,
        title: "Alice",
        config: { address: "alice@note.test", host: "imap.test", username: "alice", recent: 20 }
    });
}

describe("mirroring a mailbox", () => {
    it("puts a mail nobody has answered straight in the folder, and writes the body", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeProvider([message(1, "Quokka sighting")]);

        await mirrorFor(platform, provider).syncAccount(account.id);

        const folder = ofType(platform, "mail-folder")[0]!;
        const messages = ofType(platform, "mail-message");
        // No thread at all. One mail is a mail; a level of tree containing exactly one thing for ever
        // is what this shape is for avoiding.
        expect(ofType(platform, "mail-thread")).toHaveLength(0);
        expect(messages).toHaveLength(1);
        expect(messages[0]!.parentId).toBe(folder.id);
        expect([...platform.content.values()]).toEqual(["body of 1"]);
    });

    it("builds the thread when the reply arrives, and moves the original into it", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeProvider([message(1, "Quokka sighting")]);
        const mirror = mirrorFor(platform, provider);

        await mirror.syncAccount(account.id);
        const first = ofType(platform, "mail-message")[0]!;

        state.messages = [
            ...state.messages,
            message(2, "Re: Quokka sighting", { references: ["<1@note.test>"], inReplyTo: "<1@note.test>" })
        ];
        await mirror.syncAccount(account.id);

        const threads = ofType(platform, "mail-thread");
        expect(threads).toHaveLength(1);
        // The thread keeps the *first* subject, and the original mail is the same container it was —
        // moved, not copied, so an embed or a search hit pointing at it still points at it.
        expect(threads[0]!.title).toBe("Quokka sighting");
        const messages = ofType(platform, "mail-message");
        expect(messages).toHaveLength(2);
        expect(messages.map((entry) => entry.parentId)).toEqual([threads[0]!.id, threads[0]!.id]);
        expect(platform.containers.get(first.id)!.parentId).toBe(threads[0]!.id);
    });

    it("keeps two conversations apart when they share a subject", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeProvider([
            message(1, "Quokka sighting"),
            message(2, "Re: Quokka sighting", { references: ["<1@note.test>"], inReplyTo: "<1@note.test>" }),
            // Same subject, no References: a different conversation that happens to share a first line.
            message(3, "Re: Quokka sighting")
        ]);

        await mirrorFor(platform, provider).syncAccount(account.id);

        const folder = ofType(platform, "mail-folder")[0]!;
        const threads = ofType(platform, "mail-thread");
        expect(threads).toHaveLength(1);
        const messages = ofType(platform, "mail-message");
        expect(messages.filter((entry) => entry.parentId === threads[0]!.id)).toHaveLength(2);
        // The third is nobody's reply, so it stays a mail of its own in the folder.
        expect(messages.filter((entry) => entry.parentId === folder.id)).toHaveLength(1);
    });

    it("unwraps the single-message threads a previous version left behind, once", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeProvider([]);

        // A folder as the old mirror wrote it: a thread per mail, whether or not anybody answered.
        const folder = platform.make({
            type: "mail-folder",
            parentId: account.id,
            title: "INBOX",
            config: { path: "INBOX" }
        });
        const lonely = platform.make({
            type: "mail-thread",
            parentId: folder.id,
            title: "Receipt",
            config: { threadKey: "<r@note.test>" }
        });
        const inside = platform.make({
            type: "mail-message",
            parentId: lonely.id,
            title: "Receipt",
            config: { messageId: "<r@note.test>" }
        });
        const real = platform.make({
            type: "mail-thread",
            parentId: folder.id,
            title: "Lunch",
            config: { threadKey: "<l@note.test>" }
        });
        platform.make({ type: "mail-message", parentId: real.id, title: "Lunch", config: {} });
        platform.make({ type: "mail-message", parentId: real.id, title: "Re: Lunch", config: {} });

        await mirrorFor(platform, provider).syncAccount(account.id);

        // The thread of one is gone and its mail is in the folder, carrying the key a future reply
        // will be matched against. The real conversation is untouched.
        expect(platform.containers.has(lonely.id)).toBe(false);
        expect(platform.containers.get(inside.id)!.parentId).toBe(folder.id);
        expect((platform.containers.get(inside.id)!.config as Record<string, unknown>).threadKey).toBe("<r@note.test>");
        expect(platform.containers.has(real.id)).toBe(true);

        // And it is a migration, not a rule: the folder records that it has been done, so the next
        // poll is not a listing per thread all over again.
        expect((platform.containers.get(folder.id)!.config as Record<string, unknown>).singlesCollapsed).toBe(true);
    });

    it("asks only for what is new the second time, and creates nothing twice", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, asked } = fakeProvider([message(1, "One"), message(2, "Two")]);
        const mirror = mirrorFor(platform, provider);

        await mirror.syncAccount(account.id);
        const afterFirst = platform.containers.size;
        await mirror.syncAccount(account.id);

        expect(asked).toEqual([undefined, 2]);
        expect(platform.containers.size).toBe(afterFirst);
    });

    it("starts again when the server says the uids it had are no longer valid", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, asked, state } = fakeProvider([message(1, "One"), message(2, "Two")]);
        const mirror = mirrorFor(platform, provider);

        await mirror.syncAccount(account.id);

        // The mailbox is rebuilt underneath us: new validity, and uids counting from 1 again. This is
        // what a restarted GreenMail does, and what a restored Exchange mailbox does.
        // Different mails, so different `Message-ID`s: reusing them would be a mailbox restored from
        // backup, where the mirror is *right* to recognise them and store nothing twice.
        state.uidValidity = 2;
        state.messages = [
            message(1, "Three", { messageId: "<three@note.test>" }),
            message(2, "Four", { messageId: "<four@note.test>" })
        ];
        await mirror.syncAccount(account.id);

        // The second pass asked from the beginning rather than from a mark that no longer means
        // anything — without this the mirror goes silent for ever and looks like an empty mailbox.
        expect(asked).toEqual([undefined, undefined]);
        const subjects = [...platform.containers.values()]
            .filter((container) => container.type === "mail-message")
            .map((container) => container.title)
            .sort();
        expect(subjects).toEqual(["Four", "One", "Three", "Two"]);

        // And the new mark is stored under the new validity, so the *third* pass is incremental
        // again rather than re-reading the window every minute.
        await mirror.syncAccount(account.id);
        expect(asked).toEqual([undefined, undefined, 2]);
    });

    it("stores an attachment once, and finishes one a failed pass left behind", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const withFile = message(1, "Invoice", {
            attachments: [{ filename: "invoice.txt", contentType: "text/plain", content: new Uint8Array([1, 2, 3]) }]
        });
        const { provider } = fakeProvider([withFile]);
        const mirror = mirrorFor(platform, provider);

        await mirror.syncAccount(account.id);
        expect(platform.blobs).toHaveLength(1);

        // Wind the folder back, as a pass that died before advancing its mark would leave it. The
        // message is already there; the attachment must not be stored a second time.
        const folder = [...platform.containers.values()].find((container) => container.type === "mail-folder")!;
        await platform.client.updateContainer(folder.id, { config: { path: "INBOX" } });
        await mirror.syncAccount(account.id);

        expect(platform.blobs).toHaveLength(1);
        const files = [...platform.containers.values()].filter((container) => container.type === "file");
        expect(files).toHaveLength(1);
    });

    it("runs one pass per account however many ask at once", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, asked } = fakeProvider([message(1, "One")]);
        const mirror = mirrorFor(platform, provider);

        // The poll timer, a reconnect and "Check now", all at the same moment. Three passes would each
        // see no message stored and each store one.
        await Promise.all([
            mirror.syncAccount(account.id),
            mirror.syncAccount(account.id),
            mirror.syncAccount(account.id)
        ]);

        expect(asked).toHaveLength(1);
        const messages = [...platform.containers.values()].filter((container) => container.type === "mail-message");
        expect(messages).toHaveLength(1);
    });
});

/**
 * A conversation belongs to the account, not to a folder (ADR 0027).
 *
 * This is what the mail you send has always needed and never had: SMTP puts the copy in `Sent`, the
 * answer to it arrives in `INBOX`, and a mirror that threads inside a folder files the two halves of
 * one exchange in two places and calls neither of them the conversation.
 */
describe("a conversation across folders", () => {
    /** A mail from this account, as the server's own copy in `Sent` looks when it is read back. */
    function outgoing(uid: number, subject: string): MailMessage {
        return message(uid, subject, {
            messageId: `<sent-${uid}@note.test>`,
            from: { name: "Alice", address: "alice@note.test" },
            to: [{ name: "Bob", address: "bob@note.test" }],
            seen: true
        });
    }

    it("files a reply into the conversation it answers, and links it from the folder it arrived in", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeMailbox([
            { path: "INBOX", messages: [] },
            { path: "Sent", specialUse: "sent", messages: [outgoing(1, "Lunch?")] }
        ]);
        const mirror = mirrorFor(platform, provider);

        await mirror.syncAccount(account.id);
        const sent = ofType(platform, "mail-folder").find((folder) => folder.title === "Sent")!;
        const inbox = ofType(platform, "mail-folder").find((folder) => folder.title === "INBOX")!;
        // Nobody has answered it yet, so it is a mail on its own — in Sent, where the server put it.
        expect(ofType(platform, "mail-message").map((entry) => entry.parentId)).toEqual([sent.id]);

        // Bob answers. It arrives in INBOX, and it belongs to the conversation that started in Sent.
        state.set("INBOX", [
            message(1, "Re: Lunch?", { references: ["<sent-1@note.test>"], inReplyTo: "<sent-1@note.test>" })
        ]);
        await mirror.syncAccount(account.id);

        const threads = ofType(platform, "mail-thread");
        expect(threads).toHaveLength(1);
        // The conversation is where it started, and holds both halves of itself.
        expect(threads[0]!.parentId).toBe(sent.id);
        const messages = ofType(platform, "mail-message");
        expect(messages).toHaveLength(2);
        expect(messages.every((entry) => entry.parentId === threads[0]!.id)).toBe(true);

        // And INBOX — where the reply actually arrived — points at it rather than keeping a copy.
        const links = ofType(platform, "link");
        expect(links).toHaveLength(1);
        expect(links[0]!.parentId).toBe(inbox.id);
        expect(links[0]!.linkTo).toBe(messages.find((entry) => entry.title === "Re: Lunch?")!.id);
    });

    it("does not stack up a second link when the same window is read again", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeMailbox([
            { path: "INBOX", messages: [message(1, "Re: Lunch?", { references: ["<sent-1@note.test>"] })] },
            { path: "Sent", specialUse: "sent", messages: [outgoing(1, "Lunch?")] }
        ]);
        const mirror = mirrorFor(platform, provider);

        await mirror.syncAccount(account.id);
        // A folder whose mark was lost — a pass that died, a rebuilt server — reads its window again.
        const inbox = ofType(platform, "mail-folder").find((folder) => folder.title === "INBOX")!;
        await platform.client.updateContainer(inbox.id, { config: { path: "INBOX" } });
        await mirror.syncAccount(account.id);

        expect(ofType(platform, "link")).toHaveLength(1);
        expect(ofType(platform, "mail-message")).toHaveLength(2);
    });

    it("records the folder each mail was read from, so it can be flagged where it lives upstream", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeMailbox([
            { path: "INBOX", specialUse: "inbox", messages: [message(1, "Hello")] },
            { path: "Sent", specialUse: "sent", messages: [outgoing(2, "Lunch?")] }
        ]);

        await mirrorFor(platform, provider).syncAccount(account.id);

        const paths = ofType(platform, "mail-message").map((entry) => (entry.config as Record<string, unknown>).path);
        expect(paths.sort()).toEqual(["INBOX", "Sent"]);
        // And what each folder is *for*, which is what the account's rail is built from.
        const roles = ofType(platform, "mail-folder").map((folder) => (folder.config as Record<string, unknown>).role);
        expect(roles).toContain("inbox");
        expect(roles).toContain("sent");
        expect(roles).toContain("drafts");
    });
});
