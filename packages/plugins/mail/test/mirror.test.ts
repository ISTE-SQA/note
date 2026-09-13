import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { MailMirror } from "../service/mirror.js";
import { fakePlatform, ofType, silent } from "./platform.js";
import { readSummary } from "../src/lib/thread.js";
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
    /** Every page of a backwards walk this fake was asked for, in order. */
    const pages: number[][] = [];
    // Bumped by a test that changes a flag, exactly as a CONDSTORE server bumps it.
    const state = { messages, uidValidity, modseq: 1 };
    const provider: MailProvider = {
        listFolders: async () => [{ path: "INBOX", name: "INBOX", noSelect: false }],
        fetchRecent: async (_path, limit, cursor) => {
            // The provider's own rule, mirrored from `imap.ts`: a mark taken under a different
            // validity is not a mark at all.
            const sinceUid = cursor && cursor.uidValidity === state.uidValidity ? cursor.uid : undefined;
            asked.push(sinceUid);
            // Following a mark: the oldest `limit` above it. A first visit: the newest `limit`.
            return {
                messages: sinceUid
                    ? state.messages.filter((entry) => entry.uid > sinceUid).slice(0, limit)
                    : state.messages.slice(-limit),
                uidValidity: state.uidValidity,
                exists: state.messages.length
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
        search: async (query, options) =>
            state.messages
                .filter((entry) => entry.subject.toLowerCase().includes(query.toLowerCase()))
                .slice(0, options.limit)
                .map((entry) => ({
                    path: "INBOX",
                    uid: entry.uid,
                    messageId: entry.messageId,
                    subject: entry.subject,
                    from: entry.from?.address ?? "",
                    date: entry.date
                })),
        fetchOne: async (_path, uid) => state.messages.find((entry) => entry.uid === uid),
        listUids: async () => ({ uids: state.messages.map((entry) => entry.uid), uidValidity: state.uidValidity }),
        fetchUids: async (_path, uids) => {
            pages.push([...uids]);
            return state.messages.filter((entry) => uids.includes(entry.uid));
        },
        fetchFlags: async (_path, uids, sinceModseq) => ({
            // A `CONDSTORE` server, which is what nearly every server is: asked what has changed
            // since a modseq it has not passed, it answers with nothing at all.
            seen:
                sinceModseq === String(state.modseq)
                    ? new Map<number, boolean>()
                    : new Map(
                          state.messages
                              .filter((entry) => uids.includes(entry.uid))
                              .map((entry) => [entry.uid, entry.seen])
                      ),
            uidValidity: state.uidValidity,
            modseq: String(state.modseq)
        }),
        close: async () => undefined
    };
    return { provider, asked, flagged, pages, state };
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
                messages: sinceUid
                    ? messages.filter((entry) => entry.uid > sinceUid).slice(0, limit)
                    : messages.slice(-limit),
                uidValidity: 1,
                exists: messages.length
            };
        },
        markSeen: async () => undefined,
        send: async () => ({ messageId: "<sent@note.test>", appended: { path: "Sent", uid: 1 } }),
        search: async (query, options) =>
            [...state.entries()]
                .flatMap(([path, messages]) => messages.map((entry) => ({ path, entry })))
                .filter(({ entry }) => entry.subject.toLowerCase().includes(query.toLowerCase()))
                .slice(0, options.limit)
                .map(({ path, entry }) => ({
                    path,
                    uid: entry.uid,
                    messageId: entry.messageId,
                    subject: entry.subject,
                    from: entry.from?.address ?? "",
                    date: entry.date
                })),
        /**
         * Answers for a mailbox the *mirror* has never listed, which is what mirror-on-demand is for:
         * a search reaches folders no poll has opened, and `fetchOne` has to work there.
         */
        fetchOne: async (path, uid) => (state.get(path) ?? []).find((entry) => entry.uid === uid),
        listUids: async (path) => ({ uids: (state.get(path) ?? []).map((entry) => entry.uid), uidValidity: 1 }),
        fetchUids: async (path, uids) => (state.get(path) ?? []).filter((entry) => uids.includes(entry.uid)),
        fetchFlags: async (path, uids) => ({
            seen: new Map(
                (state.get(path) ?? []).filter((entry) => uids.includes(entry.uid)).map((e) => [e.uid, e.seen])
            ),
            uidValidity: 1
        }),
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

/** A job that never paces, so an import in a test is not a wall-clock exercise. */
function fakeJob(stopAfter = Number.POSITIVE_INFINITY) {
    const job = {
        cancelled: false,
        done: 0,
        pace: async () => undefined,
        progress(count: number) {
            job.done += count;
            if (job.done >= stopAfter) {
                job.cancelled = true;
            }
        }
    };
    return job;
}

describe("mirroring a mailbox", () => {
    it("puts a mail nobody has answered into a conversation of its own, and writes the body", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeProvider([message(1, "Quokka sighting")]);

        await mirrorFor(platform, provider).syncAccount(account.id);

        const folder = ofType(platform, "mail-folder")[0]!;
        const threads = ofType(platform, "mail-thread");
        const messages = ofType(platform, "mail-message");
        // A conversation from the first mail (ADR 0090), so a reference filed against it now keeps
        // working when somebody answers.
        expect(threads).toHaveLength(1);
        expect(threads[0]!.parentId).toBe(folder.id);
        expect(messages).toHaveLength(1);
        expect(messages[0]!.parentId).toBe(threads[0]!.id);
        expect([...platform.content.values()]).toEqual(["body of 1"]);
    });

    it("draws the row from the conversation, so a folder lists without opening one", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeProvider([message(1, "Quokka sighting")]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        const first = readSummary(ofType(platform, "mail-thread")[0]!);
        expect(first).toMatchObject({ count: 1, unread: true, drafts: 0 });
        expect(first!.latest).toMatchObject({ fromName: "Bob", preview: "body of 1" });

        state.messages = [
            ...state.messages,
            message(2, "Re: Quokka sighting", { references: ["<1@note.test>"], inReplyTo: "<1@note.test>" })
        ];
        await mirror.syncAccount(account.id);

        // Counted forward as the reply is filed, and pointing at the newest message: the row a folder
        // draws is the state of the conversation, not the mail that started it.
        const second = readSummary(ofType(platform, "mail-thread")[0]!);
        expect(second?.count).toBe(2);
        expect(second?.latest?.id).toBe(ofType(platform, "mail-message")[1]!.id);
    });

    it("files the reply into the conversation the mail it answers is already in", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeProvider([message(1, "Quokka sighting")]);
        const mirror = mirrorFor(platform, provider);

        await mirror.syncAccount(account.id);
        const thread = ofType(platform, "mail-thread")[0]!;
        const first = ofType(platform, "mail-message")[0]!;

        state.messages = [
            ...state.messages,
            message(2, "Re: Quokka sighting", { references: ["<1@note.test>"], inReplyTo: "<1@note.test>" })
        ];
        await mirror.syncAccount(account.id);

        // The same conversation container, not a second one: everything already pointing at it —
        // an embed in somebody's notes, a link in a project folder — goes on pointing at it.
        const threads = ofType(platform, "mail-thread");
        expect(threads.map((entry) => entry.id)).toEqual([thread.id]);
        expect(threads[0]!.title).toBe("Quokka sighting");
        const messages = ofType(platform, "mail-message");
        expect(messages).toHaveLength(2);
        expect(messages.map((entry) => entry.parentId)).toEqual([thread.id, thread.id]);
        expect(platform.containers.get(first.id)!.parentId).toBe(thread.id);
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

        const threads = ofType(platform, "mail-thread");
        // Two conversations, not one of three: merging them by their first line is how a mail client
        // loses somebody's reply.
        expect(threads).toHaveLength(2);
        const messages = ofType(platform, "mail-message");
        expect(messages.filter((entry) => entry.parentId === threads[0]!.id)).toHaveLength(2);
        expect(messages.filter((entry) => entry.parentId === threads[1]!.id)).toHaveLength(1);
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

    /**
     * The gap. More new mail between two passes than one pass takes used to lose everything but the
     * newest part: the mark jumped over the rest, and the import only walks below the oldest mail.
     */
    it("takes a burst larger than one pass over several passes, and loses none of it", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, asked, state } = fakeProvider([message(1, "One"), message(2, "Two")]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        state.messages.push(
            ...Array.from({ length: 30 }, (_unused, index) => message(index + 3, `Burst ${index + 3}`))
        );
        await mirror.syncAccount(account.id);
        expect(ofType(platform, "mail-message")).toHaveLength(22);
        await mirror.syncAccount(account.id);

        expect(asked).toEqual([undefined, 2, 22]);
        const uids = ofType(platform, "mail-message").map((entry) => (entry.config as { uid: number }).uid);
        expect(uids.sort((left, right) => left - right)).toEqual(
            Array.from({ length: 32 }, (_unused, index) => index + 1)
        );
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

/** Folders nobody wants to see (ADR 0155): unticked in the account's settings, or empty on the server. */
describe("hiding folders", () => {
    function folderNamed(platform: ReturnType<typeof fakePlatform>, path: string): Container {
        return ofType(platform, "mail-folder").find((folder) => (folder.config as { path?: string }).path === path)!;
    }

    it("hides a folder that is empty on the server, but never Inbox, Drafts or Sent", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeMailbox([
            { path: "INBOX", specialUse: "inbox", messages: [] },
            { path: "Sent", specialUse: "sent", messages: [] },
            { path: "Newsletters", messages: [] },
            { path: "Projects", messages: [message(1, "Kickoff")] }
        ]);
        const mirror = mirrorFor(platform, provider);

        await mirror.syncAccount(account.id);

        const hidden = (path: string) => (folderNamed(platform, path).config as { hidden?: boolean }).hidden === true;
        expect(hidden("INBOX")).toBe(false);
        expect(hidden("Sent")).toBe(false);
        expect(hidden("Newsletters")).toBe(true);
        expect(hidden("Projects")).toBe(false);

        // Mail arriving is what shows it again.
        state.get("Newsletters")!.push(message(1, "Weekly"));
        await mirror.syncAccount(account.id);
        expect(hidden("Newsletters")).toBe(false);
    });

    it("hides and stops mirroring a folder the account unticked, and keeps what it already had", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeMailbox([
            { path: "INBOX", specialUse: "inbox", messages: [message(1, "Hello")] },
            // Distinct uids across the two folders, because `message` derives the Message-ID from the uid
            // and one Message-ID in two folders is one mail filed twice.
            { path: "RSS Feeds", messages: [message(2, "Feed item")] }
        ]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        expect(ofType(platform, "mail-message")).toHaveLength(2);

        await platform.client.updateContainer(account.id, {
            config: { ...(account.config as Record<string, unknown>), hiddenFolders: ["RSS Feeds"] }
        });
        state.get("RSS Feeds")!.push(message(3, "Another feed item"));
        await mirror.syncAccount(account.id);

        expect((folderNamed(platform, "RSS Feeds").config as { hidden?: boolean }).hidden).toBe(true);
        expect(ofType(platform, "mail-message")).toHaveLength(2);
        expect((await mirror.importHistory(account.id, fakeJob())).folders).toBe(1);
    });

    it("writes nothing on a pass where no folder changed whether it is shown", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeMailbox([
            { path: "INBOX", specialUse: "inbox", messages: [message(1, "Hello")] },
            { path: "Empty", messages: [] }
        ]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        const folders = new Set(ofType(platform, "mail-folder").map((folder) => folder.id));
        const before = new Map([...folders].map((id) => [id, JSON.stringify(platform.containers.get(id)!.config)]));

        await mirror.syncAccount(account.id);

        for (const id of folders) {
            expect(JSON.stringify(platform.containers.get(id)!.config)).toBe(before.get(id));
        }
    });

    /**
     * Found on the development instance: `Sent` had been deleted on the server, its container stayed,
     * and every import asked the server to open it — "Command failed", once a minute, for ever.
     */
    it("does not import a folder the server no longer has", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const folders = [
            { path: "INBOX", specialUse: "inbox" as const, messages: [message(1, "Hello")] },
            { path: "Gone", messages: [message(2, "Old")] }
        ];
        const { provider } = fakeMailbox(folders);
        const asked: string[] = [];
        const listUids = provider.listUids.bind(provider);
        provider.listUids = async (path) => {
            asked.push(path);
            return listUids(path);
        };
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        folders.splice(1, 1);
        await mirror.importHistory(account.id, fakeJob());

        expect(asked).toEqual(["INBOX"]);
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
        // Nobody has answered it yet, and it is a conversation all the same — in Sent, where the
        // server put it. This is the whole of ADR 0090: filing a reference to it now is filing a
        // reference to the exchange.
        const started = ofType(platform, "mail-thread");
        expect(started).toHaveLength(1);
        expect(started[0]!.parentId).toBe(sent.id);

        // Bob answers. It arrives in INBOX, and it belongs to the conversation that started in Sent.
        state.set("INBOX", [
            message(1, "Re: Lunch?", { references: ["<sent-1@note.test>"], inReplyTo: "<sent-1@note.test>" })
        ]);
        await mirror.syncAccount(account.id);

        const threads = ofType(platform, "mail-thread");
        // The same conversation, not a second one beside it.
        expect(threads.map((entry) => entry.id)).toEqual([started[0]!.id]);
        expect(threads[0]!.parentId).toBe(sent.id);
        const messages = ofType(platform, "mail-message");
        expect(messages).toHaveLength(2);
        expect(messages.every((entry) => entry.parentId === threads[0]!.id)).toBe(true);

        // And INBOX — where the reply actually arrived — points at it rather than keeping a copy,
        // recording the conversation so the list does not have to read the message's parent for it.
        const links = ofType(platform, "link");
        expect(links).toHaveLength(1);
        expect(links[0]!.parentId).toBe(inbox.id);
        expect(links[0]!.linkTo).toBe(messages.find((entry) => entry.title === "Re: Lunch?")!.id);
        expect((links[0]!.config as Record<string, unknown>).conversation).toBe(threads[0]!.id);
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

/**
 * Mirror-on-demand (ADR 0062): one mail, fetched and filed because somebody clicked a search result.
 *
 * Everything here is about it being the **same writer** as the poll. A mail filed by clicking a search
 * hit and the same mail filed by the timer must be one container — threaded where it belongs, linked
 * from the folder it arrived in — or the two write paths drift and only one of them is ever looked at
 * closely.
 */
describe("storing one message on demand", () => {
    it("files a mail from a mailbox no pass has ever opened", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeMailbox([
            { path: "INBOX", specialUse: "inbox", messages: [message(1, "Recent")] },
            // Never listed by a pass in this test — it is reached only by uid, which is what a search
            // hit gives you.
            { path: "Archive/2019", messages: [message(88, "The one from years ago")] }
        ]);
        const mirror = mirrorFor(platform, provider);

        const stored = await mirror.storeOne(account.id, "Archive/2019", 88);

        expect(stored).toBeDefined();
        const message88 = platform.containers.get(stored!);
        expect(message88?.type).toBe("mail-message");
        expect(message88?.title).toBe("The one from years ago");
        // The folder was made for it, because a mail cannot be filed into a folder that is not here.
        const folder = ofType(platform, "mail-folder").find(
            (entry) => (entry.config as Record<string, unknown>).path === "Archive/2019"
        );
        expect(folder).toBeDefined();
        // In a conversation of its own, in that folder (ADR 0090) — the same shape a pass would file.
        const conversation = platform.containers.get(message88!.parentId!);
        expect(conversation?.type).toBe("mail-thread");
        expect(conversation?.parentId).toBe(folder!.id);
    });

    /**
     * The claim that makes this safe to hang off a click: clicking twice cannot make two mails, and a
     * hit for something already mirrored resolves to what is already there.
     */
    it("is idempotent, so a second click is the same container", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeMailbox([{ path: "INBOX", specialUse: "inbox", messages: [message(7, "Only once")] }]);
        const mirror = mirrorFor(platform, provider);

        const first = await mirror.storeOne(account.id, "INBOX", 7);
        const second = await mirror.storeOne(account.id, "INBOX", 7);

        expect(second).toBe(first);
        expect(ofType(platform, "mail-message").filter((entry) => entry.title === "Only once")).toHaveLength(1);
    });

    /** And the same when the poll got there first: one mail, whichever writer arrived. */
    it("resolves to what a pass already mirrored rather than filing it again", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeMailbox([
            { path: "INBOX", specialUse: "inbox", messages: [message(3, "Already here")] }
        ]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        const stored = await mirror.storeOne(account.id, "INBOX", 3);

        expect(platform.containers.get(stored!)?.title).toBe("Already here");
        expect(ofType(platform, "mail-message").filter((entry) => entry.title === "Already here")).toHaveLength(1);
    });

    /**
     * **The high-water mark must not move.**
     *
     * A mail from years ago has a uid far below the mark, and one from a folder nobody has mirrored is
     * not evidence about any other message in it. Advancing the cursor here would tell the next poll
     * that everything up to that uid has been fetched, which is the opposite of the truth — and the
     * mail between would never arrive.
     */
    it("does not tell the next poll that it has read the folder", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeMailbox([
            { path: "INBOX", specialUse: "inbox", messages: [message(1, "First"), message(2, "Second")] }
        ]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        const inbox = ofType(platform, "mail-folder").find(
            (entry) => (entry.config as Record<string, unknown>).path === "INBOX"
        )!;
        const markBefore = (platform.containers.get(inbox.id)!.config as Record<string, unknown>).lastUid;
        // Or the assertion below passes by both values being `undefined`, which would prove nothing.
        expect(markBefore).toBe(2);

        // A mail the pass has already seen, clicked again from a search result.
        await mirror.storeOne(account.id, "INBOX", 1);

        expect((platform.containers.get(inbox.id)!.config as Record<string, unknown>).lastUid).toBe(markBefore);
    });

    it("files a mail into the conversation it belongs to, exactly as a pass would", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const reply = message(9, "Re: Plans", { inReplyTo: "<4@note.test>", references: ["<4@note.test>"] });
        const { provider } = fakeMailbox([
            { path: "INBOX", specialUse: "inbox", messages: [message(4, "Plans")] },
            { path: "Archive", messages: [reply] }
        ]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        const stored = await mirror.storeOne(account.id, "Archive", 9);

        const parent = platform.containers.get(platform.containers.get(stored!)!.parentId!);
        expect(parent?.type).toBe("mail-thread");
        // Both messages in it, which is the whole of "the same writer as the poll".
        expect(ofType(platform, "mail-message").filter((entry) => entry.parentId === parent!.id)).toHaveLength(2);
    });

    it("answers with nothing when the mail has gone since the search", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeMailbox([{ path: "INBOX", specialUse: "inbox", messages: [message(1, "Here")] }]);

        // Deleted upstream between the search and the click, which is the case this exists for.
        expect(await mirrorFor(platform, provider).storeOne(account.id, "INBOX", 999)).toBeUndefined();
    });

    it("reads back a mail somebody marked read in another client", async () => {
        // The gap this closes: `seen` used to be written once, when the mail arrived, and the pass
        // never revisits what is below the high-water mark — so a mail read in Thunderbird stayed
        // bold here for ever.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const mail = message(1, "Quokka sighting");
        const { provider, state } = fakeProvider([mail]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        expect((ofType(platform, "mail-message")[0]!.config as { seen: boolean }).seen).toBe(false);

        state.messages[0]!.seen = true;
        state.modseq += 1;
        await mirror.syncAccount(account.id);

        expect((ofType(platform, "mail-message")[0]!.config as { seen: boolean }).seen).toBe(true);
    });

    it("puts the conversation's row back in step when a flag comes back", async () => {
        // The one thing that cannot be counted forward: a mail becoming read does not mean the
        // conversation has nothing unread left, and one becoming unread again has to go bold.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeProvider([message(1, "One"), message(2, "Two")]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        // Two conversations of one, both unread.
        expect(ofType(platform, "mail-thread").map((thread) => readSummary(thread)?.unread)).toEqual([true, true]);

        state.messages[0]!.seen = true;
        state.modseq += 1;
        await mirror.syncAccount(account.id);

        expect(ofType(platform, "mail-thread").map((thread) => readSummary(thread)?.unread)).toEqual([false, true]);
    });

    it("reads back a mail somebody marked *unread* again", async () => {
        // Both directions, which is the half a "mark it read here too" implementation leaves out.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeProvider([message(1, "Quokka sighting", { seen: true })]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        state.messages[0]!.seen = false;
        state.modseq += 1;
        await mirror.syncAccount(account.id);

        expect((ofType(platform, "mail-message")[0]!.config as { seen: boolean }).seen).toBe(false);
    });

    it("lists no containers at all on a pass with nothing new and nothing changed", async () => {
        // What makes the whole history affordable: the account index used to be built at the top of
        // every pass, which on an imported mailbox is tens of thousands of containers a minute to
        // discover that nothing arrived.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeProvider([message(1, "Quokka sighting")]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        const folder = ofType(platform, "mail-folder")[0]!;
        const before = platform.listings.length;
        await mirror.syncAccount(account.id);
        const during = platform.listings.slice(before);

        // The account's own children are listed — that is how folders are found — and the mail
        // inside them is not touched at all.
        // The account's own children are listed — that is how folders are found — and the mail
        // inside them is not touched at all.
        expect(during).not.toContain(folder.id);
    });

    it("does not list a conversation to file a mail into a new one", async () => {
        // What ADR 0090 had to buy back: with a conversation per mail, an index built by walking
        // every thread in the account is a listing per mail, on every pass that finds anything.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeProvider([message(1, "One"), message(2, "Two"), message(3, "Three")]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        const threads = ofType(platform, "mail-thread").map((thread) => thread.id);
        expect(threads).toHaveLength(3);

        state.messages = [...state.messages, message(4, "Four")];
        const before = platform.listings.length;
        await mirror.syncAccount(account.id);

        // The folders are listed, which is how the conversations are found. The conversations are not.
        const during = platform.listings.slice(before);
        expect(during.filter((id) => threads.includes(id))).toEqual([]);
    });

    it("imports a folder's whole past, backwards, a page at a time", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const mails = Array.from({ length: 60 }, (_unused, index) => message(index + 1, `Mail ${index + 1}`));
        const { provider, pages } = fakeProvider(mails);
        const mirror = mirrorFor(platform, provider);
        // The ordinary pass first, which takes the recent window and no more — the import walks below
        // whatever that left.
        await mirror.syncAccount(account.id);
        expect(ofType(platform, "mail-message")).toHaveLength(20);

        const report = await mirror.importHistory(account.id, fakeJob());

        expect(report).toMatchObject({ stored: 40, complete: true, cancelled: false });
        expect(ofType(platform, "mail-message")).toHaveLength(60);
        // Backwards from the window, in pages, and never one big request: that is the rate limit.
        expect(pages.every((page) => page.length <= 25)).toBe(true);
        expect(pages[0]!.at(-1)).toBe(40);
        const folder = ofType(platform, "mail-folder")[0]!;
        expect((folder.config as { historyComplete?: boolean }).historyComplete).toBe(true);
    });

    /**
     * A folder the old forward pass left a hole in: its mark says everything up to 40 was read, and
     * 21–40 never arrived. The import fills it once, and a folder that has finished its history is
     * still visited for it.
     */
    it("fills mail an earlier pass skipped below the mark, once", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const mails = Array.from({ length: 40 }, (_unused, index) => message(index + 1, `Mail ${index + 1}`));
        const { provider, state, pages } = fakeProvider(mails.slice(0, 20));
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        await mirror.importHistory(account.id, fakeJob());

        // What the old pass did: the server grew by twenty and the mark jumped over all of them — on a
        // folder mirrored before the gap check existed, so it carries no `gapsChecked`.
        state.messages = mails;
        const folder = ofType(platform, "mail-folder")[0]!;
        const older = { ...(folder.config as Record<string, unknown>), lastUid: 40 };
        delete older.gapsChecked;
        await platform.client.updateContainer(folder.id, { config: older });
        expect(ofType(platform, "mail-message")).toHaveLength(20);

        const report = await mirror.importHistory(account.id, fakeJob());

        expect(report).toMatchObject({ stored: 20, complete: true });
        expect(ofType(platform, "mail-message")).toHaveLength(40);
        expect(pages.at(-1)!.at(-1)).toBe(40);

        const asked = pages.length;
        expect(await mirror.importHistory(account.id, fakeJob())).toMatchObject({ stored: 0, folders: 0 });
        expect(pages.length).toBe(asked);
    });

    it("costs nothing to run again once a folder has reached its first mail", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, pages } = fakeProvider([message(1, "One"), message(2, "Two")]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        await mirror.importHistory(account.id, fakeJob());
        const asked = pages.length;

        const again = await mirror.importHistory(account.id, fakeJob());

        expect(again).toMatchObject({ stored: 0, folders: 0, complete: true });
        expect(pages.length).toBe(asked);
    });

    it("stops between pages, and carries on from where it stopped", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const mails = Array.from({ length: 60 }, (_unused, index) => message(index + 1, `Mail ${index + 1}`));
        const { provider } = fakeProvider(mails);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        const stopped = await mirror.importHistory(account.id, fakeJob(25));
        expect(stopped).toMatchObject({ cancelled: true, complete: false });
        expect(ofType(platform, "mail-message")).toHaveLength(45);

        const resumed = await mirror.importHistory(account.id, fakeJob());
        expect(resumed).toMatchObject({ stored: 15, complete: true });
        expect(ofType(platform, "mail-message")).toHaveLength(60);
    });

    it("walks the history again when the mailbox has been rebuilt underneath it", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeProvider([message(1, "One"), message(2, "Two")]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        await mirror.importHistory(account.id, fakeJob());

        // A restored backup: new validity, uids counting from 1 again, different mail behind them.
        state.uidValidity = 2;
        state.messages = [message(1, "Something else"), message(2, "And another")];
        await mirror.syncAccount(account.id);
        const report = await mirror.importHistory(account.id, fakeJob());

        // The cursor and the "nothing older" mark both went with the old uids, so the folder is
        // walked again rather than being trusted from a mailbox that no longer exists.
        expect(report.folders).toBe(1);
    });
});
