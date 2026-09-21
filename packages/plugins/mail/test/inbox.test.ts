import { describe, expect, it } from "vitest";
import { inboxFor } from "../src/lib/folders.js";
import { registerNavigator, showFolder, type MailTarget } from "../src/lib/navigators.js";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * Where a reader goes once a mail has gone: the account's inbox.
 *
 * Two halves, and they fail in opposite directions. Finding the inbox is a walk up to the account and a
 * listing of it, which must answer **nothing** rather than a guess for a mailbox whose folders carry no
 * roles — sending somebody to `Archive` after every send is worse than not moving them. Getting there is
 * a request offered to the mounted clients, because the composer in a reading pane is mounted by
 * `ui.embed` and cannot name the client around it.
 */

function tree(...items: Container[]) {
    const byId = new Map(items.map((item) => [item.id, item]));
    const ctx = {
        containers: {
            async get(id: string): Promise<Container> {
                const found = byId.get(id);
                if (!found) {
                    throw new Error(`no ${id}`);
                }
                return found;
            },
            async children(id: string) {
                return { items: items.filter((item) => item.parentId === id), nextCursor: null };
            }
        }
    } as unknown as ContainerContext;
    return ctx;
}

function folder(id: string, parentId: string, role: string | undefined, title = id): Container {
    return {
        id,
        type: "mail-folder",
        parentId,
        title,
        config: role ? { role } : {}
    } as unknown as Container;
}

const account = { id: "acc", type: "mail-account", parentId: null, title: "Mail", config: {} } as unknown as Container;

describe("finding the account's inbox", () => {
    it("finds it from a draft two levels down", async () => {
        const drafts = folder("drafts", "acc", "drafts", "Drafts");
        const draft = { id: "d1", type: "mail-draft", parentId: "drafts", config: {} } as unknown as Container;
        const ctx = tree(account, drafts, folder("inbox", "acc", "inbox", "INBOX"), draft);

        expect((await inboxFor(ctx, draft))?.id).toBe("inbox");
    });

    it("finds it from a reply written inside a conversation, which is a level deeper", async () => {
        const inbox = folder("inbox", "acc", "inbox", "INBOX");
        const thread = { id: "t1", type: "mail-thread", parentId: "inbox", config: {} } as unknown as Container;
        const draft = { id: "d1", type: "mail-draft", parentId: "t1", config: {} } as unknown as Container;
        const ctx = tree(account, inbox, thread, draft);

        expect((await inboxFor(ctx, draft))?.id).toBe("inbox");
    });

    it("answers nothing when no folder declares itself the inbox", async () => {
        // A mailbox mirrored before roles were recorded, or a server with no `SPECIAL-USE`. Picking the
        // first folder there would open `Archive-of-2019` after every send.
        const draft = { id: "d1", type: "mail-draft", parentId: "f1", config: {} } as unknown as Container;
        const ctx = tree(account, folder("f1", "acc", undefined, "Archive-of-2019"), draft);

        expect(await inboxFor(ctx, draft)).toBeUndefined();
    });

    it("answers nothing for a draft with no account above it at all", async () => {
        const orphan = { id: "d1", type: "mail-draft", parentId: null, config: {} } as unknown as Container;

        expect(await inboxFor(tree(orphan), orphan)).toBeUndefined();
    });
});

describe("asking the mounted clients to show a folder", () => {
    const target: MailTarget = { folderId: "inbox", subject: "INBOX" };

    function client(answer: boolean) {
        const asked: string[] = [];
        const ctx = {} as ContainerContext;
        const stop = registerNavigator(ctx, {
            reveal(request) {
                asked.push(request.folderId);
                return answer;
            }
        });
        return { asked, stop };
    }

    it("is taken by a client that can show it", async () => {
        const one = client(true);

        expect(await showFolder(target)).toBe(true);
        expect(one.asked).toEqual(["inbox"]);

        one.stop();
    });

    it("moves on to the next client when the first refuses", async () => {
        // A refusal is `reveal`'s ordinary answer for a client showing another account, or for a pane
        // too narrow to hold a list at all.
        const refuses = client(false);
        const accepts = client(true);

        expect(await showFolder(target)).toBe(true);
        expect(refuses.asked).toEqual(["inbox"]);
        expect(accepts.asked).toEqual(["inbox"]);

        refuses.stop();
        accepts.stop();
    });

    it("says nobody could when there is no client mounted, which is a composer in a tab of its own", async () => {
        expect(await showFolder(target)).toBe(false);
    });

    it("stops being asked once it has unregistered", async () => {
        const one = client(true);
        one.stop();

        expect(await showFolder(target)).toBe(false);
        expect(one.asked).toEqual([]);
    });
});
