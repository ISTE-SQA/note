import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { MailMirror } from "../service/mirror.js";
import { fakePlatform, ofType, silent } from "./platform.js";
import { FILED_VERSION, isFiled, readSummary } from "../src/lib/thread.js";
import { draftCopiesToRemove, type MailFolderRole, type MailMessage, type MailProvider } from "../service/provider.js";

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
        moveMessages: async () => undefined,
        deleteMessages: async () => undefined,
        emptyFolder: async () => undefined,
        saveDraft: async () => ({ uid: undefined }),
        removeDraft: async () => ({ removed: [] }),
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
    /** `path:uid` of each message without the `\Draft` flag; everything else counts as a draft. */
    const plain = new Set<string>();
    /** Every removal the drafts code asked for, and of which mailbox. */
    const removals: { path: string; messageId: string }[] = [];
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
        /** A move lands at the end of the destination under a uid of its own, as it does on a server. */
        moveMessages: async (path, uids, destination) => {
            const from = state.get(path) ?? [];
            const into = state.get(destination) ?? [];
            let next = Math.max(0, ...into.map((entry) => entry.uid));
            for (const entry of from.filter((candidate) => uids.includes(candidate.uid))) {
                into.push({ ...entry, uid: (next += 1) });
            }
            state.set(
                path,
                from.filter((entry) => !uids.includes(entry.uid))
            );
            state.set(destination, into);
        },
        deleteMessages: async (path, uids) => {
            state.set(
                path,
                (state.get(path) ?? []).filter((entry) => !uids.includes(entry.uid))
            );
        },
        emptyFolder: async (path) => {
            state.set(path, []);
        },
        /** Appended under a new uid, and every older copy with the same `Message-ID` gone — a server's save. */
        saveDraft: async (path, draft) => {
            const box = state.get(path) ?? [];
            const uid = Math.max(0, ...box.map((entry) => entry.uid)) + 1;
            state.set(path, [
                ...box.filter((entry) => entry.messageId !== draft.messageId),
                message(uid, draft.subject, {
                    messageId: draft.messageId,
                    markdown: draft.markdown,
                    to: draft.to.map((address) => ({ name: "", address }))
                })
            ]);
            return { uid };
        },
        /** By the real rule: exact ids, and refused when one of them is not flagged `\Draft` (see `plain`). */
        removeDraft: async (path, messageId) => {
            const box = state.get(path) ?? [];
            const copies = box.map((entry) => ({
                uid: entry.uid,
                messageId: entry.messageId,
                draft: !plain.has(`${path}:${entry.uid}`)
            }));
            const removal = draftCopiesToRemove(copies, messageId);
            removals.push({ path, messageId });
            state.set(
                path,
                box.filter((entry) => !removal.removed.includes(entry.uid))
            );
            return removal;
        },
        close: async () => undefined
    };
    return { provider, state, plain, removals };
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
    it("never reads a folder as an account, whatever its config says", async () => {
        // Security review 2026-12-14, M5: `refresh` took a thread's parent as its account, and a
        // folder's config is written at `edit` — so a grantee's IMAP server was mirrored as the owner.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const folder = platform.make({
            type: "mail-folder",
            parentId: account.id,
            title: "Shared",
            config: { host: "imap.grantee.test", port: 143, username: "grantee", path: "INBOX" }
        });
        const { provider } = fakeProvider([message(1, "Written by the grantee")]);
        const connected: string[] = [];
        const mirror = new MailMirror({
            client: platform.client,
            logger: silent,
            connect: (settings) => {
                connected.push(settings.host);
                return provider;
            }
        });

        await expect(mirror.syncAccount(folder.id)).rejects.toThrow(/not a mail account/);
        await expect(mirror.importHistory(folder.id, fakeJob())).rejects.toThrow(/not a mail account/);
        expect(connected).toEqual([]);
        expect(ofType(platform, "mail-message")).toHaveLength(0);
    });

    it("puts a mail nobody has answered into a conversation of its own, and writes the body", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeProvider([message(1, "Quokka sighting")]);

        await mirrorFor(platform, provider).syncAccount(account.id);

        const folder = ofType(platform, "mail-folder")[0]!;
        const threads = ofType(platform, "mail-thread");
        const messages = ofType(platform, "mail-message");
        // A conversation from the first mail (ADR 0027), so a reference filed against it now keeps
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

    /**
     * **A mail is dated when it was sent** (ADR 0184), and a conversation by the first and the last
     * thing in it — not by the afternoon a mailbox was mirrored, which is one afternoon for however
     * many years of mail an account holds.
     *
     * A mail has no second date of its own: nobody edits one after it leaves, so `sourceUpdatedAt`
     * stays empty and "when did this last change" falls through to when it was sent.
     */
    it("dates a mail by when it was sent and a conversation by its first and last", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const sent = "2019-03-04T11:00:00.000Z";
        const replied = "2026-08-13T10:00:00.000Z";
        const { provider, state } = fakeProvider([message(1, "Quokka sighting", { date: sent })]);
        const mirror = mirrorFor(platform, provider);

        await mirror.syncAccount(account.id);
        const first = ofType(platform, "mail-message")[0]!;
        expect(first.sourceCreatedAt).toBe(sent);
        expect(first.sourceUpdatedAt).toBeNull();

        const opening = ofType(platform, "mail-thread")[0]!;
        expect(opening.sourceCreatedAt).toBe(sent);
        expect(opening.sourceUpdatedAt).toBe(sent);

        state.messages = [
            ...state.messages,
            message(2, "Re: Quokka sighting", {
                date: replied,
                references: ["<1@note.test>"],
                inReplyTo: "<1@note.test>"
            })
        ];
        await mirror.syncAccount(account.id);

        // The reply moves the conversation's last change and leaves its beginning where it was, which
        // is what makes "started in 2019, still going" a question the index can answer.
        const thread = platform.containers.get(opening.id)!;
        expect(thread.sourceCreatedAt).toBe(sent);
        expect(thread.sourceUpdatedAt).toBe(replied);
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

    it("starts again when the rebuilt mailbox was still empty when it was first seen", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, asked, state } = fakeProvider([message(1, "One"), message(2, "Two"), message(3, "Three")]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        // A restarted GreenMail: new validity and nothing in it yet. The pass that notices has no
        // mail to move the mark with, so the old one — uid 3 of a mailbox that no longer exists — has
        // to go with the validity, or everything below it in the new numbering is never read.
        state.uidValidity = 2;
        state.messages = [];
        await mirror.syncAccount(account.id);
        state.messages = [
            message(1, "Four", { messageId: "<four@note.test>" }),
            message(2, "Five", { messageId: "<five@note.test>" })
        ];
        await mirror.syncAccount(account.id);

        expect(asked).toEqual([undefined, undefined, undefined]);
        const subjects = ofType(platform, "mail-message")
            .map((container) => container.title)
            .sort();
        expect(subjects).toEqual(["Five", "Four", "One", "Three", "Two"]);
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
        // server put it. This is the whole of ADR 0027: filing a reference to it now is filing a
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
        // Sent points at the mail that started it too: a folder's rows are its mail, one each, and
        // the conversation living there is not a row of its own (FILED_VERSION).
        const links = ofType(platform, "link");
        expect(links).toHaveLength(2);
        const inInbox = links.find((link) => link.parentId === inbox.id)!;
        expect(inInbox.linkTo).toBe(messages.find((entry) => entry.title === "Re: Lunch?")!.id);
        expect((inInbox.config as Record<string, unknown>).conversation).toBe(threads[0]!.id);
        const inSent = links.find((link) => link.parentId === sent.id)!;
        expect(inSent.linkTo).toBe(messages.find((entry) => entry.title === "Lunch?")!.id);
        expect((threads[0]!.config as Record<string, unknown>).filed).toBe(FILED_VERSION);
    });

    it("gives every mail you send in a thread you started its own row in Sent", async () => {
        // The report: the second thing you sent in an exchange you had started was nowhere in Sent,
        // and the one row that was drew the other person's latest answer.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeMailbox([
            { path: "INBOX", messages: [] },
            { path: "Sent", specialUse: "sent", messages: [outgoing(1, "Lunch?")] }
        ]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        const thread = { references: ["<sent-1@note.test>"], inReplyTo: "<sent-1@note.test>" };
        state.set("INBOX", [message(1, "Re: Lunch?", thread)]);
        state.set("Sent", [
            outgoing(1, "Lunch?"),
            { ...outgoing(2, "Re: Lunch?"), references: ["<sent-1@note.test>", "<1@note.test>"] }
        ]);
        await mirror.syncAccount(account.id);

        const sent = ofType(platform, "mail-folder").find((folder) => folder.title === "Sent")!;
        const mine = ofType(platform, "mail-message").filter(
            (entry) => (entry.config as Record<string, unknown>).from === "alice@note.test"
        );
        expect(mine).toHaveLength(2);
        const rows = ofType(platform, "link").filter((link) => link.parentId === sent.id);
        expect(rows.map((link) => link.linkTo).sort()).toEqual(mine.map((entry) => entry.id).sort());
        expect(ofType(platform, "mail-thread")).toHaveLength(1);
    });

    it("links the mail of a conversation mirrored before every mail had a row, once, and marks it", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeMailbox([
            { path: "INBOX", messages: [message(1, "Re: Lunch?", { references: ["<sent-1@note.test>"] })] },
            {
                path: "Sent",
                specialUse: "sent",
                messages: [outgoing(1, "Lunch?"), { ...outgoing(2, "Re: Lunch?"), references: ["<sent-1@note.test>"] }]
            }
        ]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        // What an older mirror left: no rows in the conversation's own folder, and no mark on it.
        const sent = ofType(platform, "mail-folder").find((folder) => folder.title === "Sent")!;
        for (const link of ofType(platform, "link").filter((entry) => entry.parentId === sent.id)) {
            await platform.client.deleteContainer(link.id);
        }
        const [thread] = ofType(platform, "mail-thread");
        const unfiled = { ...(thread!.config as Record<string, unknown>) };
        delete unfiled.filed;
        await platform.client.updateContainer(thread!.id, { config: unfiled });
        const unmarked = { ...(platform.containers.get(account.id)!.config as Record<string, unknown>) };
        delete unmarked.mailFiledMended;
        await platform.client.updateContainer(account.id, { config: unmarked });

        await mirror.syncAccount(account.id);
        await mirror.syncAccount(account.id);

        const rows = ofType(platform, "link").filter((link) => link.parentId === sent.id);
        expect(rows).toHaveLength(2);
        expect(isFiled(platform.containers.get(thread!.id)!)).toBe(true);
        expect((platform.containers.get(account.id)!.config as Record<string, unknown>).mailFiledMended).toBe(1);
    });

    it("dates the folder's pointer by the mail it points at, not by the pass that wrote it", async () => {
        // A row is ordered by its own dates (ADR 0184), and a list asks the platform for a folder
        // newest first. A pointer dated when the mirror made it puts a mail from 2019, imported this
        // afternoon, above what arrived today.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const answered = "2019-03-04T11:00:00.000Z";
        const { provider } = fakeMailbox([
            {
                path: "INBOX",
                messages: [message(1, "Re: Lunch?", { references: ["<sent-1@note.test>"], date: answered })]
            },
            { path: "Sent", specialUse: "sent", messages: [outgoing(1, "Lunch?")] }
        ]);

        await mirrorFor(platform, provider).syncAccount(account.id);

        const link = ofType(platform, "link")[0]!;
        const pointsAt = platform.containers.get(link.linkTo!)!;
        expect(link.sourceCreatedAt).toBe((pointsAt.config as { date?: string }).date);
        expect(link.sourceUpdatedAt).toBe((pointsAt.config as { date?: string }).date);
    });

    it("dates a conversation mirrored before a container had the source's own dates", async () => {
        // ADR 0184 is five days older than the list that reads it: every conversation filed before
        // it carries no dates of its own, so the platform ordered them by when this service last
        // wrote the row — which is the order an import happened to run in.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const said = "2019-03-04T11:00:00.000Z";
        const { provider } = fakeMailbox([
            { path: "INBOX", messages: [message(1, "Quokka sighting", { date: said })] }
        ]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        const thread = ofType(platform, "mail-thread")[0]!;
        await platform.client.updateContainer(thread.id, { sourceCreatedAt: null, sourceUpdatedAt: null });
        await platform.client.updateContainer(account.id, {
            config: { ...(account.config as Record<string, unknown>), threadDatesMended: 0 }
        });

        await mirror.syncAccount(account.id);

        const mended = platform.containers.get(thread.id)!;
        expect(mended.sourceUpdatedAt).toBe(said);
        expect(mended.sourceCreatedAt).toBe(said);
        // And its key survived being dated, which a write of the whole config would have undone.
        expect((mended.config as { threadKey?: string }).threadKey).toBe("<1@note.test>");
    });

    it("dates the pointers written before it did that, once", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const answered = "2019-03-04T11:00:00.000Z";
        const { provider } = fakeMailbox([
            {
                path: "INBOX",
                messages: [message(1, "Re: Lunch?", { references: ["<sent-1@note.test>"], date: answered })]
            },
            { path: "Sent", specialUse: "sent", messages: [outgoing(1, "Lunch?")] }
        ]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        // Back to what the mirror used to write: a pointer with no dates of its own at all.
        const link = ofType(platform, "link")[0]!;
        await platform.client.updateContainer(link.id, { sourceCreatedAt: null, sourceUpdatedAt: null });
        await platform.client.updateContainer(account.id, {
            config: { ...(account.config as Record<string, unknown>), linkDatesMended: 0 }
        });

        await mirror.syncAccount(account.id);

        const pointsAt = platform.containers.get(link.linkTo!)!;
        expect(platform.containers.get(link.id)!.sourceUpdatedAt).toBe((pointsAt.config as { date?: string }).date);
        expect((platform.containers.get(account.id)!.config as { linkDatesMended?: number }).linkDatesMended).toBe(2);
    });

    it("finishes dating conversations whose summaries predate the first date, and then writes nothing", async () => {
        // Production, v1.0.15: 1,871 of 1,941 conversations carried a summary written before it
        // recorded `first`, and a start the migration had backfilled. The repair read that silence as
        // a disagreement, rewrote the same two hundred rows every minute for ten hours, and never
        // reached the conversation behind them whose date really was wrong.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeMailbox([{ path: "INBOX", messages: [message(1, "Quokka sighting")] }]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        const inbox = ofType(platform, "mail-folder")[0]!;

        const conversation = (index: number, stored: string, said: string): Container =>
            platform.make({
                type: "mail-thread",
                parentId: inbox.id,
                title: `Old ${index}`,
                config: {
                    threadKey: `<old-${index}@note.test>`,
                    summary: {
                        count: 1,
                        unread: false,
                        drafts: 0,
                        latest: {
                            id: `m${index}`,
                            from: "bob@note.test",
                            fromName: "Bob",
                            to: [],
                            date: said,
                            preview: ""
                        }
                    }
                },
                sourceCreatedAt: stored,
                sourceUpdatedAt: stored
            });
        for (let index = 0; index < 250; index += 1) {
            // The same instant written another way, which is how the platform reads its column back.
            const said = new Date(Date.UTC(2020, 0, 1, 0, index)).toISOString();
            conversation(index, said.replace(".000Z", "Z"), said);
        }
        // Behind all of them: a conversation a reply was joined into without its dates moving.
        const behind = conversation(250, "2026-09-18T17:42:17.000Z", "2026-09-20T16:14:11.000Z");
        await platform.client.updateContainer(account.id, {
            config: {
                ...(platform.containers.get(account.id)!.config as Record<string, unknown>),
                threadDatesMended: 0
            }
        });

        const written: string[] = [];
        const update = platform.client.updateContainer.bind(platform.client);
        platform.client.updateContainer = (async (id: string, patch: never) => {
            written.push(id);
            return update(id, patch);
        }) as typeof platform.client.updateContainer;

        await mirror.syncAccount(account.id);
        expect(platform.containers.get(behind.id)!.sourceUpdatedAt).toBe("2026-09-20T16:14:11.000Z");
        expect((platform.containers.get(account.id)!.config as { threadDatesMended?: number }).threadDatesMended).toBe(
            1
        );

        written.length = 0;
        await mirror.syncAccount(account.id);
        const threads = new Set(ofType(platform, "mail-thread").map((thread) => thread.id));
        expect(written.filter((id) => threads.has(id))).toEqual([]);
    });

    it("dates the links the first link repair marked done and left undated", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const answered = "2026-08-21T12:08:43.000Z";
        const { provider } = fakeMailbox([
            {
                path: "INBOX",
                messages: [message(1, "Re: Lunch?", { references: ["<sent-1@note.test>"], date: answered })]
            },
            { path: "Sent", specialUse: "sent", messages: [outgoing(1, "Lunch?")] }
        ]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        // What v1.0.14 left behind: a link with no dates, and the account marked as if it had them.
        const link = ofType(platform, "link")[0]!;
        await platform.client.updateContainer(link.id, { sourceCreatedAt: null, sourceUpdatedAt: null });
        await platform.client.updateContainer(account.id, {
            config: { ...(platform.containers.get(account.id)!.config as Record<string, unknown>), linkDatesMended: 1 }
        });

        await mirror.syncAccount(account.id);

        const pointsAt = platform.containers.get(link.linkTo!)!;
        expect(platform.containers.get(link.id)!.sourceUpdatedAt).toBe((pointsAt.config as { date?: string }).date);
        expect((platform.containers.get(account.id)!.config as { linkDatesMended?: number }).linkDatesMended).toBe(2);
    });

    it("reaches an undated link behind more dated ones than a pass may look at", async () => {
        // cluster6 after the fix above: 223 link targets, the first 200 already dated, so every pass
        // read those, dated nothing, stopped at its bound, and logged "dated 0 link(s)" for ever.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeMailbox([{ path: "INBOX", messages: [message(1, "Quokka sighting")] }]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        const inbox = ofType(platform, "mail-folder")[0]!;
        const thread = ofType(platform, "mail-thread")[0]!;

        const pointer = (index: number, dated: boolean): Container => {
            const said = new Date(Date.UTC(2020, 0, 1, 0, index)).toISOString();
            const target = platform.make({
                type: "mail-message",
                parentId: thread.id,
                title: `Old ${index}`,
                config: { date: said }
            });
            return platform.make({
                type: "link",
                parentId: inbox.id,
                title: "",
                linkTo: target.id,
                config: { conversation: thread.id },
                ...(dated ? { sourceCreatedAt: said, sourceUpdatedAt: said } : {})
            });
        };
        for (let index = 0; index < 250; index += 1) {
            pointer(index, true);
        }
        const behind = pointer(250, false);
        await platform.client.updateContainer(account.id, {
            config: { ...(platform.containers.get(account.id)!.config as Record<string, unknown>), linkDatesMended: 1 }
        });

        await mirror.syncAccount(account.id);

        expect(platform.containers.get(behind.id)!.sourceUpdatedAt).toBe(
            new Date(Date.UTC(2020, 0, 1, 4, 10)).toISOString()
        );
        expect((platform.containers.get(account.id)!.config as { linkDatesMended?: number }).linkDatesMended).toBe(2);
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

        // One row per mail, in the folder it arrived in — and still one each after the re-read.
        expect(ofType(platform, "link")).toHaveLength(2);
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
        // In a conversation of its own, in that folder (ADR 0027) — the same shape a pass would file.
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
        // What ADR 0027 had to buy back: with a conversation per mail, an index built by walking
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
     * 21–40 never arrived. The **ordinary pass** fills it, once — it used to be part of a history
     * import, so an account with the import turned off was never checked and a repair shipped after
     * the fact reached nobody.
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

        await mirror.syncAccount(account.id);

        expect(ofType(platform, "mail-message")).toHaveLength(40);
        expect(pages.at(-1)!.at(-1)).toBe(40);

        // And not again on the next pass: the folder carries when it was last looked at.
        const asked = pages.length;
        await mirror.syncAccount(account.id);
        expect(pages.length).toBe(asked);
    });

    it("asks again once the check has gone stale, because a mirror that only appends cannot see a hole", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const mails = Array.from({ length: 10 }, (_unused, index) => message(index + 1, `Mail ${index + 1}`));
        const { provider, state, pages } = fakeProvider(mails);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        await mirror.syncAccount(account.id);
        const asked = pages.length;

        // A hole punched after the check: a mail the server answered nothing about, or one deleted
        // here without going through the mail plugin. Nothing in the tree can tell.
        const folder = ofType(platform, "mail-folder")[0]!;
        const lost = ofType(platform, "mail-message").find((entry) => (entry.config as { uid: number }).uid === 5)!;
        await platform.client.deleteContainer(lost.id);
        await platform.client.updateContainer(folder.id, {
            config: { ...(folder.config as Record<string, unknown>), gapsCheckedAt: new Date(0).toISOString() }
        });

        await mirror.syncAccount(account.id);

        expect(pages.length).toBeGreaterThan(asked);
        expect(state.messages).toHaveLength(10);
        expect(ofType(platform, "mail-message").map((entry) => (entry.config as { uid: number }).uid)).toContain(5);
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

/**
 * The server's drafts mailbox, both ways (ADR 0164).
 *
 * The rule under every test here is that a draft is its `Message-ID` and not its uid: every save on
 * every client is a new uid, and the one thing that must never happen is a save being read back as a
 * second draft.
 */
describe("the server's drafts mailbox", () => {
    const draftFolders = (platform: ReturnType<typeof fakePlatform>) =>
        ofType(platform, "mail-folder").filter((folder) => (folder.config as { role?: string }).role === "drafts");

    function withDrafts(drafts: MailMessage[], inbox: MailMessage[] = []) {
        return fakeMailbox([
            { path: "INBOX", specialUse: "inbox", messages: inbox },
            { path: "Drafts", specialUse: "drafts", messages: drafts }
        ]);
    }

    it("mirrors a draft saved elsewhere as a draft, in the conversation it answers", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = withDrafts(
            [
                message(1, "Re: Lunch?", {
                    messageId: "<d1@note.test>",
                    inReplyTo: "<1@note.test>",
                    references: ["<1@note.test>"],
                    markdown: "Yes, one o'clock"
                }),
                message(2, "Plan", { messageId: "<d2@note.test>", markdown: "A first go" })
            ],
            [message(1, "Lunch?")]
        );
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        const folders = draftFolders(platform);
        const thread = ofType(platform, "mail-thread")[0]!;
        const drafts = ofType(platform, "mail-draft");
        expect(folders).toHaveLength(1);
        expect(ofType(platform, "mail-message")).toHaveLength(1);
        expect(drafts).toHaveLength(2);
        const reply = drafts.find((draft) => draft.title === "Re: Lunch?")!;
        const plan = drafts.find((draft) => draft.title === "Plan")!;
        expect(reply.parentId).toBe(thread.id);
        expect(plan.parentId).toBe(folders[0]!.id);
        expect(platform.content.get(plan.id)).toBe("A first go");
        expect(plan.config).toMatchObject({
            to: ["alice@note.test"],
            messageId: "<d2@note.test>",
            upstream: { path: "Drafts", uid: 2 }
        });
        // Listed in the drafts folder, which is how the next pass finds it again.
        expect(ofType(platform, "link").map((link) => link.linkTo)).toContain(reply.id);

        await mirror.syncAccount(account.id);
        expect(ofType(platform, "mail-draft")).toHaveLength(2);
    });

    it("sweeps a link left in Drafts to a draft that was sent or thrown away", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = withDrafts(
            [
                message(1, "Re: Lunch?", {
                    messageId: "<d1@note.test>",
                    inReplyTo: "<1@note.test>",
                    references: ["<1@note.test>"]
                })
            ],
            [message(1, "Lunch?")]
        );
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        const reply = ofType(platform, "mail-draft")[0]!;
        expect(ofType(platform, "link").map((link) => link.linkTo)).toContain(reply.id);

        // Thrown away here, and gone from the server; the link it had in Drafts is still standing,
        // as the platform's settle used to leave it.
        await platform.client.deleteContainer(reply.id);
        state.set("Drafts", []);
        await mirror.syncAccount(account.id);

        expect(ofType(platform, "link").map((link) => link.linkTo)).not.toContain(reply.id);
    });

    it("never walks the drafts mailbox as mail, however far back an import goes", async () => {
        // An import runs *after* the once-per-account pass that turns drafts mirrored as mail back
        // into drafts, so a mailbox it walked was a mailbox that filled up with them again.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = withDrafts([message(1, "Half-written"), message(2, "Also half-written")]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        await mirror.importHistory(account.id, fakeJob());

        expect(ofType(platform, "mail-message")).toHaveLength(0);
        expect(ofType(platform, "mail-draft")).toHaveLength(2);
    });

    it("takes a conversation the drafts folder was left holding back to the folder its mail came from", async () => {
        // The state ADR 0164 left behind: before it, a draft was mirrored as a received message, and
        // a received message *starts a conversation where it landed*. The real reply then joined that
        // conversation, so removing the draft-message left live mail standing in Drafts for ever.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = withDrafts([]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        const drafts = draftFolders(platform)[0]!;
        const inbox = ofType(platform, "mail-folder").find(
            (folder) => (folder.config as { path?: string }).path === "INBOX"
        )!;
        const thread = platform.make({
            type: "mail-thread",
            parentId: drafts.id,
            title: "Lunch?",
            config: { threadKey: "<1@note.test>" }
        });
        const asMail = platform.make({
            type: "mail-message",
            parentId: thread.id,
            title: "Lunch?",
            config: { uid: 4, path: "Drafts", messageId: "<1@note.test>", date: new Date(10).toISOString() }
        });
        const reply = platform.make({
            type: "mail-message",
            parentId: thread.id,
            title: "Re: Lunch?",
            config: { uid: 9, path: "INBOX", messageId: "<r@note.test>", date: new Date(20).toISOString() }
        });
        const pointer = platform.make({ type: "link", parentId: inbox.id, title: "", linkTo: reply.id });

        await mirror.syncAccount(account.id);

        // The draft mirrored as mail is not mail and is gone; the conversation is where its remaining
        // mail came from; and the folder it moved into no longer points at a message it now holds.
        expect(platform.containers.get(asMail.id)!.deletedAt).not.toBeNull();
        expect(platform.containers.get(thread.id)!.parentId).toBe(inbox.id);
        expect(platform.containers.get(pointer.id)!.deletedAt).not.toBeNull();
        expect(readSummary(platform.containers.get(thread.id)!)).toMatchObject({ count: 1 });
    });

    it("drops what the drafts folder points at when it is not an unsent mail, and removes an empty one", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = withDrafts([]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        const drafts = draftFolders(platform)[0]!;
        const inbox = ofType(platform, "mail-folder").find(
            (folder) => (folder.config as { path?: string }).path === "INBOX"
        )!;
        const elsewhere = platform.make({ type: "mail-thread", parentId: inbox.id, title: "Lunch?", config: {} });
        const message = platform.make({
            type: "mail-message",
            parentId: elsewhere.id,
            title: "Lunch?",
            config: { uid: 2, path: "INBOX", messageId: "<2@note.test>" }
        });
        const stale = platform.make({ type: "link", parentId: drafts.id, title: "", linkTo: message.id });
        const empty = platform.make({ type: "mail-thread", parentId: drafts.id, title: "Nothing", config: {} });

        await mirror.syncAccount(account.id);

        // Only the pointer goes: what it pointed at is somebody's mail and stays where it is.
        expect(platform.containers.get(stale.id)!.deletedAt).not.toBeNull();
        expect(platform.containers.get(message.id)!.deletedAt).toBeNull();
        expect(platform.containers.get(empty.id)!.deletedAt).not.toBeNull();
    });

    it("does not report a mail this account sent as one that arrived", async () => {
        // The copy the server files in Sent, and the copy that comes back to the Inbox when you write
        // to a list you are on or to yourself: both are your own message, and a workflow watching for
        // mail should not run for either. Sent from Outlook, it read as news and was announced as news.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = fakeMailbox([
            {
                path: "INBOX",
                specialUse: "inbox",
                messages: [
                    message(1, "From me", { from: { name: "Alice", address: "Alice@Note.TEST" } }),
                    message(2, "From Bob")
                ]
            }
        ]);
        await mirrorFor(platform, provider).syncAccount(account.id);

        expect(platform.fired.map((entry) => entry.from)).toEqual(["bob@note.test"]);
    });

    it("takes somebody's newer save of a draft, and lets go of one sent from another client", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = withDrafts([
            message(1, "Note", { messageId: "<d1@note.test>" }),
            message(2, "Plan", { messageId: "<d2@note.test>", markdown: "A first go" })
        ]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        state.set("Drafts", [message(3, "Plan, revised", { messageId: "<d2@note.test>", markdown: "A second go" })]);
        await mirror.syncAccount(account.id);

        const drafts = ofType(platform, "mail-draft");
        expect(drafts).toHaveLength(1);
        expect(platform.content.get(drafts[0]!.id)).toBe("A second go");
        expect(drafts[0]!.config).toMatchObject({ subject: "Plan, revised", upstream: { path: "Drafts", uid: 3 } });
    });

    it("saves a draft written here to the server, and never reads its own save back as a second one", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = withDrafts([]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        const draft = platform.make({
            type: "mail-draft",
            parentId: draftFolders(platform)[0]!.id,
            title: "Hello",
            config: { to: ["bob@note.test"], cc: [], subject: "Hello", draft: true }
        });

        // The pointer comes back as well as being written: the composer keeps it, because the row it
        // would otherwise merge its headers onto is the shell's store and may not have the save yet.
        const saved = await mirror.saveDraft(account.id, draft.id, "First words");
        const { messageId } = platform.containers.get(draft.id)!.config as { messageId: string };
        expect(saved).toEqual({ saved: true, messageId, upstream: { path: "Drafts", uid: 1 } });
        expect(state.get("Drafts")!.map((entry) => [entry.messageId, entry.markdown])).toEqual([
            [messageId, "First words"]
        ]);

        await mirror.saveDraft(account.id, draft.id, "Second words");
        expect(state.get("Drafts")!.map((entry) => entry.markdown)).toEqual(["Second words"]);
        expect(platform.containers.get(draft.id)!.config).toMatchObject({ messageId, upstream: { uid: 2 } });

        await mirror.syncAccount(account.id);
        expect(ofType(platform, "mail-draft")).toHaveLength(1);
        // Recognised by its uid as this side's own save, so the body here was never written over.
        expect(platform.content.has(draft.id)).toBe(false);
    });

    it("takes the server's copy out when the draft is sent or thrown away here", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = withDrafts([]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        const draft = platform.make({
            type: "mail-draft",
            parentId: draftFolders(platform)[0]!.id,
            title: "Hello",
            config: { to: [], cc: [], subject: "Hello", draft: true }
        });
        await mirror.saveDraft(account.id, draft.id, "Words");

        await platform.client.deleteContainer(draft.id);
        await mirror.discardDraft(platform.containers.get(draft.id)!);
        expect(state.get("Drafts")).toEqual([]);
    });

    it("takes the server's copy out by its Message-ID when the pointer to it has been lost", async () => {
        // A composer merging its headers onto a row the push has not reached yet writes `upstream`
        // back off the container. The id is what identifies the copy; the mailbox is the account's.
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = withDrafts([]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        const draft = platform.make({
            type: "mail-draft",
            parentId: draftFolders(platform)[0]!.id,
            title: "Hello",
            config: { to: [], cc: [], subject: "Hello", draft: true }
        });
        await mirror.saveDraft(account.id, draft.id, "Words");
        const { messageId } = platform.containers.get(draft.id)!.config as { messageId: string };
        await platform.client.updateContainer(draft.id, { config: { subject: "Hello", draft: true, messageId } });

        await platform.client.deleteContainer(draft.id);
        await mirror.discardDraft(platform.containers.get(draft.id)!);
        expect(state.get("Drafts")).toEqual([]);
    });

    it("takes the server's copy out on a connection the sender already holds", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = withDrafts([]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        const draft = platform.make({
            type: "mail-draft",
            parentId: draftFolders(platform)[0]!.id,
            title: "Hello",
            config: { to: [], cc: [], subject: "Hello", draft: true }
        });
        await mirror.saveDraft(account.id, draft.id, "Words");

        // What the send does, inside the lock it is already holding: no second login, no waiting on
        // the deletion the browser makes a moment later.
        expect(await mirror.removeDraftWith(provider, account.id, platform.containers.get(draft.id)!)).toBe(true);
        expect(state.get("Drafts")).toEqual([]);
    });

    /**
     * Security review 2026-12-14, M4: a draft's config is written by anybody with `edit` on it, and
     * its removal expunged by `Message-ID` from the mailbox that config named.
     */
    describe("a draft whose config names somebody's mail", () => {
        async function forged(config: Record<string, unknown>) {
            const platform = fakePlatform();
            const account = accountIn(platform);
            const box = withDrafts([], [message(1, "Lunch?")]);
            const mirror = mirrorFor(platform, box.provider);
            await mirror.syncAccount(account.id);
            const draft = platform.make({
                type: "mail-draft",
                parentId: draftFolders(platform)[0]!.id,
                title: "Hello",
                config: { draft: true, ...config }
            });
            return { platform, account, mirror, draft, ...box };
        }

        it("removes nothing from the mailbox it names when thrown away", async () => {
            const { platform, mirror, draft, state, removals } = await forged({
                messageId: "<1@note.test>",
                upstream: { path: "INBOX", uid: 1 }
            });

            await platform.client.deleteContainer(draft.id);
            await mirror.discardDraft(platform.containers.get(draft.id)!);

            expect(state.get("INBOX")!.map((entry) => entry.uid)).toEqual([1]);
            expect(removals.map((entry) => entry.path)).toEqual(["Drafts"]);
        });

        it("removes nothing from the mailbox it names when marked sent", async () => {
            const { platform, account, mirror, draft, provider, state } = await forged({
                messageId: "<1@note.test>",
                upstream: { path: "INBOX", uid: 1 }
            });

            expect(await mirror.removeDraftWith(provider, account.id, platform.containers.get(draft.id)!)).toBe(false);
            expect(state.get("INBOX")!.map((entry) => entry.uid)).toEqual([1]);
        });

        it("keeps a message with that id in Drafts that is not a draft", async () => {
            // The guard behind the first: mail moved into the drafts mailbox carries no `\Draft`.
            const { platform, mirror, draft, state, plain } = await forged({ messageId: "<moved@note.test>" });
            state.get("Drafts")!.push(message(9, "Moved here", { messageId: "<moved@note.test>" }));
            plain.add("Drafts:9");

            await platform.client.deleteContainer(draft.id);
            await mirror.discardDraft(platform.containers.get(draft.id)!);

            expect(state.get("Drafts")!.map((entry) => entry.uid)).toEqual([9]);
        });

        it("matches the id exactly, never as the substring IMAP's SEARCH HEADER matches", () => {
            const copies = [
                { uid: 1, messageId: "<abc@note.test>", draft: true },
                { uid: 2, messageId: "<a@note.test>", draft: true },
                { uid: 3, messageId: "<a@note.test>", draft: true }
            ];
            expect(draftCopiesToRemove(copies, "<a@note.test>")).toEqual({ removed: [2, 3] });
            expect(draftCopiesToRemove(copies, "@note.test")).toEqual({ removed: [] });
            expect(
                draftCopiesToRemove([...copies, { uid: 4, messageId: "<a@note.test>", draft: false }], "<a@note.test>")
            ).toMatchObject({ removed: [], refused: expect.stringContaining("not a draft") });
        });

        it("is not saved into a mailbox its drafts folder was made to name", async () => {
            // A save removes older copies with the same id, so a save into INBOX was a deletion too.
            const { platform, account, mirror, draft, state } = await forged({ messageId: "<1@note.test>" });
            const folder = draftFolders(platform)[0]!;
            await platform.client.updateContainer(folder.id, { config: { ...folder.config, path: "INBOX" } });

            expect(await mirror.saveDraft(account.id, draft.id, "Words")).toEqual({ saved: false });
            expect(state.get("INBOX")!.map((entry) => [entry.uid, entry.subject])).toEqual([[1, "Lunch?"]]);
        });
    });

    it("saves nothing for an account whose server has no drafts mailbox", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeMailbox([{ path: "INBOX", specialUse: "inbox", messages: [] }]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        const draft = platform.make({
            type: "mail-draft",
            parentId: draftFolders(platform)[0]!.id,
            title: "Hello",
            config: { draft: true }
        });

        expect(await mirror.saveDraft(account.id, draft.id, "Words")).toEqual({ saved: false });
        expect([...state.keys()]).toEqual(["INBOX"]);
    });

    it("folds a drafts folder of ours into the server's once the server's is known", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const ours = platform.make({
            type: "mail-folder",
            parentId: account.id,
            title: "Drafts",
            config: { role: "drafts" }
        });
        const draft = platform.make({ type: "mail-draft", parentId: ours.id, title: "Unfinished", config: {} });
        const { provider } = withDrafts([]);
        await mirrorFor(platform, provider).syncAccount(account.id);

        const folders = draftFolders(platform);
        expect(folders).toHaveLength(1);
        expect((folders[0]!.config as { path?: string }).path).toBe("Drafts");
        expect(platform.containers.get(draft.id)!.parentId).toBe(folders[0]!.id);
    });

    it("takes out drafts an earlier version mirrored as mail, and brings them back as drafts", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider } = withDrafts([message(1, "Half written", { messageId: "<d1@note.test>" })]);
        const mirror = mirrorFor(platform, provider);
        // What an earlier version left: the draft filed as a received mail, in a conversation of the folder.
        const folder = platform.make({
            type: "mail-folder",
            parentId: account.id,
            title: "Drafts",
            config: { path: "Drafts", role: "drafts", lastUid: 1 }
        });
        const thread = platform.make({
            type: "mail-thread",
            parentId: folder.id,
            title: "Half written",
            config: { threadKey: "<d1@note.test>" }
        });
        platform.make({
            type: "mail-message",
            parentId: thread.id,
            title: "Half written",
            config: { uid: 1, path: "Drafts", messageId: "<d1@note.test>" }
        });

        await mirror.syncAccount(account.id);
        expect(ofType(platform, "mail-message")).toHaveLength(0);
        expect(ofType(platform, "mail-thread")).toHaveLength(0);
        expect(ofType(platform, "mail-draft").map((draft) => draft.title)).toEqual(["Half written"]);
    });
});

/** Delete, Junk, Not junk and Empty: moved on the server first, then here (ADR 0164). */
describe("deleting mail and filing it as junk", () => {
    function mailbox() {
        return fakeMailbox([
            {
                path: "INBOX",
                specialUse: "inbox",
                messages: [
                    message(1, "Hello"),
                    message(2, "Re: Hello", { inReplyTo: "<1@note.test>", references: ["<1@note.test>"] })
                ]
            },
            { path: "Trash", specialUse: "trash", messages: [] },
            {
                path: "Junk",
                specialUse: "junk",
                messages: [message(1, "You have won", { messageId: "<won@spam.test>" })]
            }
        ]);
    }

    const folderAt = (platform: ReturnType<typeof fakePlatform>, path: string) =>
        ofType(platform, "mail-folder").find((folder) => (folder.config as { path?: string }).path === path)!;
    const titled = (platform: ReturnType<typeof fakePlatform>, title: string) =>
        ofType(platform, "mail-message").find((entry) => entry.title === title)!;

    it("moves a mail to Trash, out of its conversation here, and into a conversation of Trash's own", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = mailbox();
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        expect(await mirror.moveMail(account.id, [titled(platform, "Re: Hello")], "trash")).toBe(1);
        expect(state.get("INBOX")!.map((entry) => entry.subject)).toEqual(["Hello"]);
        expect(state.get("Trash")!.map((entry) => entry.subject)).toEqual(["Re: Hello"]);
        expect(ofType(platform, "mail-message").map((entry) => entry.title)).toEqual(["Hello", "You have won"]);

        // The next pass files it from Trash — and not back into the conversation it was deleted from.
        await mirror.syncAccount(account.id);
        const trashed = titled(platform, "Re: Hello");
        expect(platform.containers.get(trashed.parentId!)!.parentId).toBe(folderAt(platform, "Trash").id);
        expect(titled(platform, "Hello").parentId).not.toBe(trashed.parentId);
    });

    it("deletes for good what is already in Trash, and the conversation it leaves empty", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = mailbox();
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        await mirror.moveMail(account.id, [titled(platform, "Re: Hello")], "trash");
        await mirror.syncAccount(account.id);

        expect(await mirror.moveMail(account.id, [titled(platform, "Re: Hello")], "trash", undefined, "owner")).toBe(1);
        expect(state.get("Trash")).toEqual([]);
        const trash = folderAt(platform, "Trash");
        expect(ofType(platform, "mail-thread").filter((thread) => thread.parentId === trash.id)).toEqual([]);
    });

    /**
     * A shared account runs every call on its owner's IMAP credential (ADR 0112), so a person who may
     * edit it, and does not own it, may move mail to Trash and may not delete it past Trash (ADR 0164).
     */
    it("moves to Trash for somebody who does not own the account, and refuses them deleting for good", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = mailbox();
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        expect(await mirror.moveMail(account.id, [titled(platform, "Re: Hello")], "trash", undefined, "grantee")).toBe(
            1
        );
        expect(state.get("Trash")!.map((entry) => entry.subject)).toEqual(["Re: Hello"]);
        await mirror.syncAccount(account.id);

        await expect(
            mirror.moveMail(account.id, [titled(platform, "Re: Hello")], "trash", undefined, "grantee")
        ).rejects.toThrow("Only the account's owner");
        await expect(mirror.moveMail(account.id, [titled(platform, "Re: Hello")], "trash")).rejects.toThrow(
            "Only the account's owner"
        );
        expect(state.get("Trash")!.map((entry) => entry.subject)).toEqual(["Re: Hello"]);
        expect(titled(platform, "Re: Hello")).toBeDefined();

        await expect(mirror.emptyMailbox(account.id, folderAt(platform, "Trash"), "grantee")).rejects.toThrow(
            "Only the account's owner"
        );
        expect(state.get("Trash")!.map((entry) => entry.subject)).toEqual(["Re: Hello"]);
    });

    it("refuses somebody who does not own the account deleting for good where the server has no Trash", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeMailbox([
            { path: "INBOX", specialUse: "inbox", messages: [message(1, "Hello")] }
        ]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        await expect(
            mirror.moveMail(account.id, [titled(platform, "Hello")], "trash", undefined, "grantee")
        ).rejects.toThrow("Only the account's owner");
        expect(state.get("INBOX")).toHaveLength(1);
        expect(await mirror.moveMail(account.id, [titled(platform, "Hello")], "trash", undefined, "owner")).toBe(1);
        expect(state.get("INBOX")).toEqual([]);
    });

    it("files a mail as junk, and moves one out of Junk back to the Inbox", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = mailbox();
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        expect(await mirror.moveMail(account.id, [titled(platform, "You have won")], "inbox")).toBe(1);
        expect(state.get("Junk")).toEqual([]);
        expect(state.get("INBOX")!.map((entry) => entry.subject)).toContain("You have won");
        // Not junk means out of Junk; a mail already somewhere else is left where it is.
        expect(await mirror.moveMail(account.id, [titled(platform, "Hello")], "inbox")).toBe(0);

        expect(await mirror.moveMail(account.id, [titled(platform, "Hello")], "junk")).toBe(1);
        expect(state.get("Junk")!.map((entry) => entry.subject)).toEqual(["Hello"]);
    });

    it("empties Trash on the server and here", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = mailbox();
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);
        await mirror.moveMail(account.id, [titled(platform, "Re: Hello")], "trash");
        await mirror.syncAccount(account.id);

        expect(await mirror.emptyMailbox(account.id, folderAt(platform, "Trash"), "owner")).toBe(1);
        expect(state.get("Trash")).toEqual([]);
        expect(ofType(platform, "mail-message").map((entry) => entry.title)).toEqual(["Hello", "You have won"]);
    });

    it("empties nothing but Trash and Junk", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = mailbox();
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        await expect(mirror.emptyMailbox(account.id, folderAt(platform, "INBOX"))).rejects.toThrow(
            "Only Trash and Junk"
        );
        expect(state.get("INBOX")).toHaveLength(2);
    });
});

describe("conversations filed under a key nothing can match", () => {
    /**
     * The state a mailbox is in the moment this fix is deployed: mail already mirrored, and one
     * exchange split in two because a reply's `References` arrived comma-separated and came back
     * from the parse as a single id holding the lot.
     *
     * Built by hand rather than by a pass, because a pass under the fixed parser cannot produce it —
     * which is the whole reason the repair has to exist.
     */
    function mirrored(platform: ReturnType<typeof fakePlatform>) {
        const account = accountIn(platform);
        const inbox = platform.make({
            type: "mail-folder",
            parentId: account.id,
            title: "INBOX",
            config: { path: "INBOX", role: "inbox", lastUid: 1, uidValidity: 1 }
        });
        const kept = platform.make({
            type: "mail-thread",
            parentId: inbox.id,
            title: "Quokka sighting",
            config: { threadKey: "<1@note.test>" }
        });
        platform.make({
            type: "mail-message",
            parentId: kept.id,
            title: "Quokka sighting",
            config: {
                uid: 1,
                path: "INBOX",
                messageId: "<1@note.test>",
                threadKey: "<1@note.test>",
                date: new Date(10).toISOString()
            }
        });
        return { account, inbox, kept };
    }

    /** A conversation standing on its own under a key that is a whole `References` header. */
    function stranded(platform: ReturnType<typeof fakePlatform>, inbox: Container, key: string, uid = 9) {
        const thread = platform.make({
            type: "mail-thread",
            parentId: inbox.id,
            title: "AW: Quokka sighting",
            config: { threadKey: key }
        });
        const message = platform.make({
            type: "mail-message",
            parentId: thread.id,
            title: "AW: Quokka sighting",
            config: {
                uid,
                path: "INBOX",
                messageId: `<${uid}@note.test>`,
                threadKey: key,
                date: new Date(20).toISOString()
            }
        });
        return { thread, message };
    }

    it("joins one to the exchange its first id names", async () => {
        const platform = fakePlatform();
        const { account, inbox, kept } = mirrored(platform);
        const { thread, message: reply } = stranded(platform, inbox, "<1@note.test>,<7@other.test>");

        await mirrorFor(platform, fakeProvider([]).provider).syncAccount(account.id);

        // The mail is in the conversation it always answered, keyed by the id it always named, and
        // the conversation it was stranded in is gone rather than left empty.
        expect(platform.containers.get(reply.id)!.parentId).toBe(kept.id);
        expect((platform.containers.get(reply.id)!.config as { threadKey?: string }).threadKey).toBe("<1@note.test>");
        expect(platform.containers.get(thread.id)!.deletedAt).not.toBeNull();
        expect(readSummary(platform.containers.get(kept.id)!)).toMatchObject({ count: 2 });
    });

    it("re-keys one there is nothing here to join it to", async () => {
        const platform = fakePlatform();
        const { account, inbox } = mirrored(platform);
        const { thread, message: reply } = stranded(platform, inbox, "<7@other.test>,<8@other.test>");

        await mirrorFor(platform, fakeProvider([]).provider).syncAccount(account.id);

        // Left where it stands — its own mail is all there is — but under the key the mail that
        // started it will produce when it arrives, or when the import reaches it.
        expect(platform.containers.get(thread.id)!.deletedAt).toBeNull();
        expect((platform.containers.get(thread.id)!.config as { threadKey?: string }).threadKey).toBe("<7@other.test>");
        expect((platform.containers.get(reply.id)!.config as { threadKey?: string }).threadKey).toBe("<7@other.test>");
    });

    it("keeps one copy of a mail both conversations held", async () => {
        const platform = fakePlatform();
        const { account, inbox, kept } = mirrored(platform);
        const { message: twice } = stranded(platform, inbox, "<1@note.test>,<7@other.test>", 1);

        await mirrorFor(platform, fakeProvider([]).provider).syncAccount(account.id);

        // Same mailbox, same uid: the same mail, and a conversation must not come out of this
        // holding it twice.
        expect(platform.containers.get(twice.id)!.deletedAt).not.toBeNull();
        expect(readSummary(platform.containers.get(kept.id)!)).toMatchObject({ count: 1 });
    });

    it("walks the account once, because nothing makes these any more", async () => {
        const platform = fakePlatform();
        const { account, inbox } = mirrored(platform);
        const mirror = mirrorFor(platform, fakeProvider([]).provider);
        stranded(platform, inbox, "<1@note.test>,<7@other.test>");
        await mirror.syncAccount(account.id);

        const { thread } = stranded(platform, inbox, "<1@note.test>,<8@other.test>", 11);
        await mirror.syncAccount(account.id);

        // The mark stands: this is a repair of what a fixed parser can no longer produce, and the
        // listing it costs is not worth paying every minute for ever.
        expect(platform.containers.get(thread.id)!.deletedAt).toBeNull();
        expect((platform.containers.get(account.id)!.config as { threadKeysMended?: number }).threadKeysMended).toBe(1);
    });

    it("files a reply whose whole References arrived as one id into the conversation it answers", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const { provider, state } = fakeProvider([message(1, "Quokka sighting")]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        state.messages = [
            ...state.messages,
            message(2, "AW: Quokka sighting", { references: ["<1@note.test>,<7@other.test>"] })
        ];
        await mirror.syncAccount(account.id);

        // A provider that could not split the header is not a reason to open a second conversation:
        // the key is the first id *in* the entry.
        expect(ofType(platform, "mail-thread")).toHaveLength(1);
        expect(readSummary(ofType(platform, "mail-thread")[0]!)).toMatchObject({ count: 2 });
    });
});

describe("plain-text mail stored under an older decoding", () => {
    it("is fetched again and written as it now decodes, once, and HTML mail is left alone", async () => {
        const platform = fakePlatform();
        const account = accountIn(platform);
        const damaged = "Oben.\n\nAm 27.08.26 um 02:06 schrieb Anna:\n> Hallo > sortiert\n> -- Uni Stuttgart\nTel 1";
        const decoded = "Oben.\n\nAm 27.08.26 um 02:06 schrieb Anna:\n> Hallo sortiert\n\n-- \nUni Stuttgart\nTel 1";
        const plain = message(1, "Re: Antrag", { markdown: damaged });
        const rich = message(2, "Newsletter", { markdown: "rich", html: "<p>rich</p>" });
        const { provider, state } = fakeMailbox([{ path: "INBOX", specialUse: "inbox", messages: [plain, rich] }]);
        const mirror = mirrorFor(platform, provider);
        await mirror.syncAccount(account.id);

        // What a mirror before BODY_DECODED left: the damaged text, no mark on the mail or the account.
        const stored = ofType(platform, "mail-message");
        for (const entry of stored) {
            const config = { ...(entry.config as Record<string, unknown>) };
            delete config.bodyDecoded;
            await platform.client.updateContainer(entry.id, { config });
        }
        const accountConfig = { ...(platform.containers.get(account.id)!.config as Record<string, unknown>) };
        delete accountConfig.bodiesMended;
        await platform.client.updateContainer(account.id, { config: accountConfig });
        const richId = stored.find((entry) => entry.title === "Newsletter")!.id;
        platform.content.set(richId, "rich, as stored");

        // The server's copy, decoded as it now is.
        state.set("INBOX", [{ ...plain, markdown: decoded }, rich]);
        await mirror.syncAccount(account.id);

        const plainId = stored.find((entry) => entry.title === "Re: Antrag")!.id;
        expect(platform.content.get(plainId)).toBe(decoded);
        expect((platform.containers.get(plainId)!.config as Record<string, unknown>).bodyDecoded).toBe(1);
        expect(platform.content.get(richId)).toBe("rich, as stored");
        expect((platform.containers.get(account.id)!.config as Record<string, unknown>).bodiesMended).toBe(1);

        // Done means done: the next pass fetches nothing again.
        state.set("INBOX", [{ ...plain, markdown: "changed upstream" }, rich]);
        await mirror.syncAccount(account.id);
        expect(platform.content.get(plainId)).toBe(decoded);
    });
});
