import { draftListing } from "../src/components/composer/listing.js";
import { draftConfig } from "../src/lib/draft.js";
import { dropOutgoing, putOutgoing } from "../src/lib/outgoing.js";
import type { Container } from "@note/protocol";
import type { ContainerContext } from "@note/plugin-api";
import { describe, expect, it } from "vitest";
import { ref, shallowRef } from "vue";

/**
 * The composer's view of a room's drafts (`components/composer/listing.ts`), against a room whose
 * listing is fixed.
 */

function draft(id: string, createdAt: string): Container {
    return {
        id,
        type: "rocketchat-draft",
        parentId: "room",
        createdAt,
        config: draftConfig({ threadId: "" })
    } as unknown as Container;
}

function boxFor(listed: Container[]) {
    const ctx = {
        log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        containers: {
            children: async () => ({ items: listed, nextCursor: null }),
            contents: async () => new Map<string, string>()
        }
    } as unknown as ContainerContext;
    const attached: string[] = [];
    const box = {
        draft: shallowRef<Container | undefined>(),
        drafts: shallowRef<Container[]>([]),
        draftNow: shallowRef<Container | undefined>(),
        starting: ref(false),
        attach: async (container: Container) => {
            attached.push(container.id);
            box.draft.value = container;
        },
        detach: () => {
            box.draft.value = undefined;
        },
        busy: () => false
    };
    const listing = draftListing({ ctx, roomId: "room" }, box);
    return { box, attached, listing };
}

describe("a room opened again while a message is still being sent from it", () => {
    it("does not put the message being sent back into the box", async () => {
        // The server's row still reads as a plain draft: the window has not handed it over yet.
        const sending = draft("being-sent", "2026-11-27T10:00:00.000Z");
        putOutgoing("room", {
            draft: sending,
            body: "on its way",
            threadId: "",
            sending: { at: "2026-11-27T10:00:01.000Z", state: "sending", messageIds: [] }
        });
        try {
            const { box, attached, listing } = boxFor([sending]);
            await listing.load();
            expect(attached).toEqual([]);
            expect(box.drafts.value).toEqual([]);
        } finally {
            dropOutgoing("room", sending.id);
        }
    });

    it("still offers the room's other drafts", async () => {
        const sending = draft("being-sent-2", "2026-11-27T10:00:00.000Z");
        const kept = draft("kept", "2026-11-27T09:00:00.000Z");
        putOutgoing("room", {
            draft: sending,
            body: "on its way",
            threadId: "",
            sending: { at: "2026-11-27T10:00:01.000Z", state: "sending", messageIds: [] }
        });
        try {
            const { box, attached, listing } = boxFor([kept, sending]);
            await listing.load();
            expect(attached).toEqual(["kept"]);
            expect(box.drafts.value.map((candidate) => candidate.id)).toEqual(["kept"]);
        } finally {
            dropOutgoing("room", sending.id);
        }
    });
});
