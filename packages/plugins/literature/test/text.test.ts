import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { sourceProjection, type SourceClient } from "../service/text.js";

/**
 * A source's text projection reads its comment only from a page filed under the source, and only
 * inside a walk the platform began (14 December review, M1 and M2): `commentId` is a string anybody
 * who can edit the source can set, and the read is composed at whatever authority the walk began at.
 */

function container(id: string, type: string, parentId: string | null, config: Record<string, unknown> = {}): Container {
    return { id, title: id, parentId, type, config } as unknown as Container;
}

/** A client over one source and its children, recording which containers' text it was asked for. */
function clientOver(commentId: string, children: Container[]): { client: SourceClient; read: string[] } {
    const read: string[] = [];
    const source = container("source-1", "literature", "library-1", { commentId });
    const client = {
        getContainer: async () => source,
        iterateChildren: async function* () {
            yield* children;
        },
        getContainerText: async (id: string) => {
            read.push(id);
            return { text: `text of ${id}`, source: "document", truncated: false };
        }
    } as unknown as SourceClient;
    return { client, read };
}

describe("a source's text projection", () => {
    it("includes the comment filed under the source", async () => {
        const { client, read } = clientOver("comment-1", [container("comment-1", "document", "source-1")]);

        expect(await sourceProjection(client, "source-1", "pt_ticket")).toContain("Comment:\ntext of comment-1");
        expect(read).toEqual(["comment-1"]);
    });

    it("reads nothing through a commentId that names a container outside the source", async () => {
        const { client, read } = clientOver("someone-elses", [container("comment-1", "document", "source-1")]);

        expect(await sourceProjection(client, "source-1", "pt_ticket")).not.toContain("Comment:");
        expect(read).toEqual([]);
    });

    it("composes nothing when the platform handed it no ticket", async () => {
        const { client, read } = clientOver("comment-1", [container("comment-1", "document", "source-1")]);

        await sourceProjection(client, "source-1", undefined);

        expect(read).toEqual([]);
    });
});
