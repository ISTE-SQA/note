import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { DraftIndex } from "../service/drafts.js";
import { fakePlatform, ofType, silent } from "./platform.js";
import { justStarted } from "../src/lib/draft.js";
import { readSummary } from "../src/lib/thread.js";

/**
 * The drafts folder, and the links that make it complete.
 *
 * An unsent reply lives inside the conversation it answers (ADR 0025), which is right and which used
 * to mean the only way to find one was to remember which conversation you left it in. The folder
 * points at every one of them; nothing moves.
 */
describe("the drafts folder", () => {
    function accountWithFolder(platform: ReturnType<typeof fakePlatform>) {
        const account = platform.make({ type: "mail-account", parentId: null, title: "Alice" });
        const inbox = platform.make({
            type: "mail-folder",
            parentId: account.id,
            title: "INBOX",
            config: { path: "INBOX", role: "inbox" }
        });
        const drafts = platform.make({
            type: "mail-folder",
            parentId: account.id,
            title: "Drafts",
            config: { role: "drafts" }
        });
        return { account, inbox, drafts };
    }

    function indexFor(platform: ReturnType<typeof fakePlatform>): DraftIndex {
        return new DraftIndex({ client: platform.client, logger: silent });
    }

    it("points at a reply being written inside a conversation", async () => {
        const platform = fakePlatform();
        const { inbox, drafts } = accountWithFolder(platform);
        const thread = platform.make({ type: "mail-thread", parentId: inbox.id, title: "Lunch?" });
        const draft = platform.make({ type: "mail-draft", parentId: thread.id, title: "Re: Lunch?" });

        await indexFor(platform).follow({ containerId: draft.id, change: "created" });

        const links = ofType(platform, "link");
        expect(links).toHaveLength(1);
        expect(links[0]!.parentId).toBe(drafts.id);
        expect(links[0]!.linkTo).toBe(draft.id);
        // The draft has not moved: it is still in the conversation it answers, which is where it is
        // written and where it will be sent from.
        expect(platform.containers.get(draft.id)!.parentId).toBe(thread.id);
    });

    it("marks the conversation as having a reply waiting, and unmarks it", async () => {
        // The row a folder draws comes from the conversation's own summary (ADR 0090), and this
        // handler is the one place that sees a draft appear or go — including the agent's.
        const platform = fakePlatform();
        const { inbox } = accountWithFolder(platform);
        const thread = platform.make({ type: "mail-thread", parentId: inbox.id, title: "Lunch?" });
        platform.make({ type: "mail-message", parentId: thread.id, title: "Lunch?", config: { seen: true } });
        const draft = platform.make({ type: "mail-draft", parentId: thread.id, title: "Re: Lunch?" });
        const index = indexFor(platform);

        await index.follow({ containerId: draft.id, change: "created" });
        expect(readSummary(platform.containers.get(thread.id)!)).toMatchObject({ count: 1, drafts: 1 });

        await platform.client.deleteContainer(draft.id);
        await index.follow({ containerId: draft.id, change: "deleted" });
        expect(readSummary(platform.containers.get(thread.id)!)?.drafts).toBe(0);
    });

    it("leaves a draft written straight into the folder alone", async () => {
        const platform = fakePlatform();
        const { drafts } = accountWithFolder(platform);
        const draft = platform.make({ type: "mail-draft", parentId: drafts.id, title: "New message" });

        await indexFor(platform).follow({ containerId: draft.id, change: "created" });

        // It is already here. A link beside it would list the same unsent mail twice.
        expect(ofType(platform, "link")).toHaveLength(0);
    });

    it("drops the row when the draft is sent or thrown away", async () => {
        const platform = fakePlatform();
        const { inbox } = accountWithFolder(platform);
        const thread = platform.make({ type: "mail-thread", parentId: inbox.id, title: "Lunch?" });
        const draft = platform.make({ type: "mail-draft", parentId: thread.id, title: "Re: Lunch?" });
        const index = indexFor(platform);

        await index.follow({ containerId: draft.id, change: "created" });
        expect(ofType(platform, "link")).toHaveLength(1);

        // Sent: the composer removes the draft, and the platform emits the deletion. A soft-deleted
        // container is still readable, which is what lets this find out what it was.
        platform.containers.set(draft.id, { ...draft, deletedAt: new Date().toISOString() } as Container);
        await index.follow({ containerId: draft.id, change: "deleted" });

        expect(ofType(platform, "link")).toHaveLength(0);
    });

    it("ignores its own links, so following the event stream is not a loop", async () => {
        const platform = fakePlatform();
        const { inbox } = accountWithFolder(platform);
        const thread = platform.make({ type: "mail-thread", parentId: inbox.id, title: "Lunch?" });
        const draft = platform.make({ type: "mail-draft", parentId: thread.id, title: "Re: Lunch?" });
        const index = indexFor(platform);

        await index.follow({ containerId: draft.id, change: "created" });
        const link = ofType(platform, "link")[0]!;
        // The link's own creation arrives back through the same subscription. A handler that did not
        // check the type would answer it with a second link, and that one with a third.
        await index.follow({ containerId: link.id, change: "created" });

        expect(ofType(platform, "link")).toHaveLength(1);
    });

    it("indexes what was written before the folder existed, once", async () => {
        const platform = fakePlatform();
        const { account, inbox, drafts } = accountWithFolder(platform);
        const thread = platform.make({ type: "mail-thread", parentId: inbox.id, title: "Lunch?" });
        platform.make({ type: "mail-draft", parentId: thread.id, title: "Re: Lunch?" });
        platform.make({ type: "mail-draft", parentId: inbox.id, title: "To somebody new" });
        const index = indexFor(platform);

        await index.backfill(account, drafts);
        expect(ofType(platform, "link")).toHaveLength(2);

        // A second pass is a listing of the folder and nothing else: the account records that the
        // walk has been done, because it is the one walk this plugin does of everything.
        await index.backfill(platform.containers.get(account.id)!, drafts);
        expect(ofType(platform, "link")).toHaveLength(2);
    });
});

/**
 * Which draft the caret goes into, which is a question about the container and not about the view.
 *
 * Both hosts ask it — a conversation for the reply Reply just made, and the draft's own view for the
 * mail New message just made — because neither journey has any view state that survives it
 * (`src/lib/draft.ts`). A composer that opens with the focus still on the button somebody pressed
 * makes them click a second time to begin.
 */
describe("a draft that was just started", () => {
    it("takes the caret when it was made seconds ago", () => {
        const draft = { createdAt: new Date(Date.now() - 2_000).toISOString() } as Container;
        expect(justStarted(draft)).toBe(true);
    });

    it("leaves the keyboard alone when it is one somebody came back to", () => {
        const draft = { createdAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() } as Container;
        expect(justStarted(draft)).toBe(false);
    });
});
