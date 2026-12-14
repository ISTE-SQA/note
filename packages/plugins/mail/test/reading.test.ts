import type { Container, PluginRpcEnvelope } from "@note/protocol";
import { describe, expect, it } from "vitest";
import type { MailContext } from "../service/context.js";
import { markRead } from "../service/mail-actions.js";
import { MailMirror } from "../service/mirror.js";
import type { MailMessage, MailProvider } from "../service/provider.js";
import { readSummary } from "../src/lib/thread.js";
import { fakePlatform, ofType, silent } from "./platform.js";

/**
 * "Mark as read" against a flag pass running at the same moment.
 *
 * The pass reads the server's flags at one moment and writes them a listing later, and a read here
 * stores `\Seen` and then writes `seen: true`. Interleaved, the pass wrote the `false` it had read
 * before the store back over the `true` — the mail went bold again a second after it was opened — and
 * each writer put back a whole config read before the other's write. These tests hold the pass open at
 * the exact points where that happened.
 */

/** A promise and the function that settles it, for holding one side of a race open. */
function gate(): { wait: Promise<void>; open: () => void } {
    let open = (): void => undefined;
    const wait = new Promise<void>((resolve) => (open = resolve));
    return { wait, open };
}

/** Every promise chain that can move without the gates moving has moved. */
async function settle(): Promise<void> {
    for (let round = 0; round < 5; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
}

function message(uid: number, subject: string, seen = false): MailMessage {
    return {
        uid,
        messageId: `<${uid}@reading.test>`,
        inReplyTo: undefined,
        references: [],
        subject,
        from: { name: "Bob", address: "bob@note.test" },
        to: [{ name: "Alice", address: "alice@note.test" }],
        cc: [],
        date: new Date(1_700_000_000_000 + uid).toISOString(),
        markdown: `body of ${uid}`,
        html: undefined,
        attachments: [],
        seen
    };
}

/**
 * One `INBOX` on a `CONDSTORE` server, with a hook after the flags are read and one after a store, so
 * a test can stop either half where the race was.
 */
function fakeServer(messages: MailMessage[]) {
    const state = { messages, modseq: 1, folderLists: 0 };
    const hooks: { afterFetch?: () => Promise<void>; afterStore?: () => Promise<void> } = {};
    const unused = async (): Promise<never> => {
        throw new Error("not used here");
    };
    const provider = {
        listFolders: async () => {
            state.folderLists += 1;
            return [{ path: "INBOX", name: "INBOX", noSelect: false, specialUse: "inbox" as const }];
        },
        fetchRecent: async (_path: string, limit: number, cursor?: { uid: number }) => ({
            messages: state.messages.filter((entry) => entry.uid > (cursor?.uid ?? 0)).slice(0, limit),
            uidValidity: 1,
            exists: state.messages.length
        }),
        fetchFlags: async (_path: string, uids: number[], sinceModseq?: string) => {
            // What the server says at the moment it is asked — which is the whole of the race.
            const seen =
                sinceModseq === String(state.modseq)
                    ? new Map<number, boolean>()
                    : new Map(state.messages.filter((entry) => uids.includes(entry.uid)).map((e) => [e.uid, e.seen]));
            const modseq = String(state.modseq);
            await hooks.afterFetch?.();
            return { seen, uidValidity: 1, modseq };
        },
        markSeen: async (_path: string, uids: number[]) => {
            for (const entry of state.messages.filter((candidate) => uids.includes(candidate.uid))) {
                entry.seen = true;
            }
            state.modseq += 1;
            await hooks.afterStore?.();
        },
        fetchOne: async (_path: string, uid: number) => state.messages.find((entry) => entry.uid === uid),
        fetchUids: async (_path: string, uids: number[]) => state.messages.filter((e) => uids.includes(e.uid)),
        listUids: async () => ({ uids: state.messages.map((entry) => entry.uid), uidValidity: 1 }),
        send: unused,
        search: async () => [],
        moveMessages: unused,
        deleteMessages: unused,
        emptyFolder: unused,
        saveDraft: unused,
        removeDraft: unused,
        close: async () => undefined
    } as unknown as MailProvider;
    return { provider, state, hooks };
}

/** An account mirrored once from `messages`, and what the tests need to drive it. */
async function mirrored(messages: MailMessage[]) {
    const platform = fakePlatform();
    const account = platform.make({
        type: "mail-account",
        parentId: null,
        title: "Alice",
        config: { address: "alice@note.test", host: "imap.test", username: "alice", recent: 20 }
    });
    const server = fakeServer(messages);
    const mirror = new MailMirror({ client: platform.client, logger: silent, connect: () => server.provider });
    await mirror.syncAccount(account.id);
    const context = {
        client: platform.client,
        logger: silent,
        baseUrl: "",
        token: "",
        mirror: () => mirror
    } as unknown as MailContext;
    /** The mirrored mail with this uid, as the platform holds it now. */
    const mail = (uid: number): Container =>
        ofType(platform, "mail-message").find((entry) => entry.config?.uid === uid)!;
    /** "Mark as read" on the mail with this uid, as the reader sends it. */
    const read = (uid: number) =>
        markRead(context, {
            containerId: mail(uid).id,
            action: "read",
            userId: "owner",
            containerType: "mail-message"
        } as PluginRpcEnvelope);
    /** Whether the conversation the mail with this uid is in is drawn bold. */
    const bold = (uid: number) => readSummary(platform.containers.get(mail(uid).parentId!)!)?.unread;
    return { platform, account, server, mirror, mail, read, bold };
}

describe("marking a mail read while a pass runs", () => {
    it("keeps it read when the pass read its flags just before the store", async () => {
        const { account, server, mirror, mail, read, bold } = await mirrored([message(1, "Quokka sighting")]);
        // New mail arriving is what moves the modseq and makes the next pass read flags at all.
        server.state.messages.push(message(2, "Wombat sighting"));
        server.state.modseq += 1;

        // The pass has the flags — mail 1 unread — and is about to write them.
        const fetched = gate();
        const held = gate();
        server.hooks.afterFetch = async () => {
            fetched.open();
            await held.wait;
        };
        const pass = mirror.syncAccount(account.id);
        await fetched.wait;
        server.hooks.afterFetch = undefined;

        // The mail is opened then: stored `\Seen` upstream, and given every chance to finish here.
        const reading = read(1);
        await settle();
        expect(server.state.messages[0]!.seen).toBe(true);

        held.open();
        await Promise.all([pass, reading]);

        expect(mail(1).config?.seen).toBe(true);
        expect(bold(1)).toBe(false);
        // And the pass after, which reads the store, leaves it so.
        await mirror.syncAccount(account.id);
        expect(mail(1).config?.seen).toBe(true);
        expect(bold(1)).toBe(false);
    });

    it("still brings back a mail marked unread on another device after it was read here", async () => {
        const { account, server, mirror, mail, read, bold } = await mirrored([message(1, "Quokka sighting")]);
        expect(await read(1)).toEqual({ read: 1 });
        expect(mail(1).config?.seen).toBe(true);
        expect(bold(1)).toBe(false);

        // Marked unread again on the phone.
        server.state.messages[0]!.seen = false;
        server.state.modseq += 1;
        await mirror.syncAccount(account.id);

        expect(mail(1).config?.seen).toBe(false);
        expect(bold(1)).toBe(true);
    });

    it("keeps what was written onto the mail while the store was in flight", async () => {
        const { platform, server, mail, read } = await mirrored([message(1, "Quokka sighting")]);
        const stored = gate();
        const held = gate();
        server.hooks.afterStore = async () => {
            stored.open();
            await held.wait;
        };
        const reading = read(1);
        await stored.wait;

        // The pictures loaded while the server was being told: another writer of the same config.
        const before = mail(1);
        await platform.client.updateContainer(before.id, { config: { ...before.config, imagesLoaded: true } });
        held.open();
        await reading;

        expect(mail(1).config).toMatchObject({ seen: true, imagesLoaded: true });
    });
});

describe("a flag pass writing what it read", () => {
    it("changes only `seen`, on the mail as it is now rather than as the pass listed it", async () => {
        const { platform, account, server, mirror, mail } = await mirrored([message(1, "Quokka sighting")]);
        // Read on another device, so the next pass has a flag to write.
        server.state.messages[0]!.seen = true;
        server.state.modseq += 1;

        // Another writer reaches the mail just after the pass has listed it.
        const scan = platform.client.iterateByType.bind(platform.client);
        platform.client.iterateByType = async function* (type: string, options?: { limit?: number }) {
            yield* scan(type, options);
            if (type === "mail-message") {
                const listed = mail(1);
                await platform.client.updateContainer(listed.id, {
                    config: { ...listed.config, imagesLoaded: true }
                });
            }
        } as typeof platform.client.iterateByType;
        await mirror.syncAccount(account.id);

        expect(mail(1).config).toMatchObject({ seen: true, imagesLoaded: true });
    });
});

describe("the account's lock", () => {
    it("is still held by work queued behind a pass after that pass has ended", async () => {
        const { account, server, mirror } = await mirrored([message(1, "Quokka sighting")]);
        server.state.modseq += 1;
        const fetched = gate();
        const held = gate();
        server.hooks.afterFetch = async () => {
            fetched.open();
            await held.wait;
        };
        const pass = mirror.syncAccount(account.id);
        await fetched.wait;
        server.hooks.afterFetch = undefined;

        // Work queued behind the pass, still running after the pass has finished.
        const working = gate();
        const busy = gate();
        const work = mirror.exclusive(account.id, async () => {
            working.open();
            await busy.wait;
        });
        held.open();
        await pass;
        await working.wait;

        // A poll now must wait for that work, not start a pass beside it.
        const lists = server.state.folderLists;
        const poll = mirror.syncAccount(account.id);
        await settle();
        expect(server.state.folderLists).toBe(lists);

        busy.open();
        await Promise.all([work, poll]);
    });
});
